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
import { beforeAll, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type * as AuthModule from "@/lib/emulator/auth";
import type * as DisputeStoreModule from "@/lib/dispute-store";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type * as SyncStoreModule from "@/lib/sync-store";
import type * as WebhookStoreModule from "@/lib/webhook-store";
import type { ReceivedEvent } from "@/lib/webhook-store";
import type { EmulatorResponse } from "@/lib/emulator/wire";
import { at, key } from "../support/at";

tempDataDir("money", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});
let handlers: typeof HandlersModule;
let store: typeof SyncStoreModule;
let auth: typeof AuthModule;
let disputeStore: typeof DisputeStoreModule;
let webhooks: typeof WebhookStoreModule;
/** A bearer this emulator minted — every authenticated call carries it. */
let token: string;

beforeAll(async () => {
  handlers = await import("@/lib/emulator/handlers");
  store = await import("@/lib/sync-store");
  auth = await import("@/lib/emulator/auth");
  disputeStore = await import("@/lib/dispute-store");
  webhooks = await import("@/lib/webhook-store");
  token = auth.issueToken().accessToken;
});

/**
 * An authenticated emulator request, the way the route makes one. It asks
 * for `return=representation`, as a client that reads the amounts and the
 * captures off a response has to: the minimal default is held in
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

/** The `details[]` of a PayPal-shaped 4xx. */
function details(res: EmulatorResponse): Array<Record<string, string>> {
  return (body(res).details ?? []) as Array<Record<string, string>>;
}

/** The single issue code a 422 refusal carries. */
function issue(res: EmulatorResponse): string | undefined {
  return details(res)[0]?.issue;
}

/**
 * What a refusal's one `information_link` carries besides its href. Sandbox
 * decorates Payments v2's by route (#732, credentialed): `encType` on the
 * authorization capture's 422s, neither key on the void's or the refund's.
 */
function linkShape(res: EmulatorResponse): Record<string, unknown> {
  const links = (body(res).links ?? []) as Array<Record<string, unknown>>;
  expect(links).toHaveLength(1);
  return Object.fromEntries(
    Object.entries(at(links, 0)).filter(([name]) => name !== "href"),
  );
}

/** `purchase_units[0].payments.captures[0]` of a capture response. */
function firstCapture(res: EmulatorResponse): Record<string, unknown> {
  const units = body(res).purchase_units as Array<{
    payments: { captures: Array<Record<string, unknown>> };
  }>;
  return at(at(units, 0).payments.captures, 0);
}

async function createOrder(
  value: string,
  intent: "CAPTURE" | "AUTHORIZE" = "CAPTURE",
  currency = "USD",
): Promise<string> {
  const res = await call("POST", ["v2", "checkout", "orders"], {
    intent,
    purchase_units: [{ amount: { currency_code: currency, value } }],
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
  currency = "USD",
): Promise<string> {
  const id = await createOrder(value, intent, currency);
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

function captureAuthorization(
  authId: string,
  payload: Record<string, unknown> = {},
): Promise<EmulatorResponse> {
  return call(
    "POST",
    ["v2", "payments", "authorizations", authId, "capture"],
    payload,
  );
}

/**
 * The void with no `Prefer`, so it answers its default 204 with no body;
 * its `return=representation` answer is held in
 * tests/unit/emulator-prefer.test.ts.
 */
function voidAuthorization(authId: string): Promise<EmulatorResponse> {
  return handlers.handleEmulatorRequest(
    "POST",
    ["v2", "payments", "authorizations", authId, "void"],
    {},
    new URLSearchParams(),
    { headers: new Headers({ authorization: `Bearer ${token}` }) },
  );
}

const CAPTURE_COMPLETED = "PAYMENT.CAPTURE.COMPLETED";
const ORDER_COMPLETED = "CHECKOUT.ORDER.COMPLETED";

/**
 * The deliveries stored for an order, oldest first, once every `expected`
 * type has landed. Webhooks are fire-and-forget, so a test waits for the
 * events it expects before it says what else was or was not sent.
 */
async function deliveredFor(
  orderId: string,
  expected: readonly string[],
): Promise<ReceivedEvent[]> {
  return vi.waitFor(async () => {
    const delivered = await webhooks.getEventsForResources([orderId], 50);
    expect(delivered.map((event) => event.type)).toEqual(
      expect.arrayContaining([...expected]),
    );
    return delivered;
  });
}

/** The event types stored for an order, sorted, once `expected` landed. */
async function deliveredTypes(
  orderId: string,
  expected: readonly string[],
): Promise<string[]> {
  return (await deliveredFor(orderId, expected))
    .map((event) => event.type)
    .sort();
}

/** The one stored envelope of a type, parsed. */
function envelopeOf(
  delivered: readonly ReceivedEvent[],
  type: string,
): { resource_type: string; resource: Record<string, unknown> } {
  const matches = delivered.filter((event) => event.type === type);
  expect(matches, type).toHaveLength(1);
  return JSON.parse(at(matches, 0).rawBody) as {
    resource_type: string;
    resource: Record<string, unknown>;
  };
}

/** What the emulator's verify-webhook-signature answers a stored delivery. */
async function verificationOf(event: ReceivedEvent): Promise<string> {
  const res = await call(
    "POST",
    ["v1", "notifications", "verify-webhook-signature"],
    {
      auth_algo: event.headers["paypal-auth-algo"],
      cert_url: event.headers["paypal-cert-url"],
      transmission_id: event.headers["paypal-transmission-id"],
      transmission_sig: event.headers["paypal-transmission-sig"],
      transmission_time: event.headers["paypal-transmission-time"],
      webhook_id: event.headers["x-paypal-emulator-webhook-id"],
      webhook_event: JSON.parse(event.rawBody) as unknown,
    },
  );
  expect(res.status).toBe(200);
  return String(body(res).verification_status);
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
    expect(auth.tokenRecord(String(minted.access_token))?.kind).toBe(
      "merchant",
    );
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

    // The refresh grant is out of scope offline (#983); authorization_code is
    // served now, for Log in with PayPal (tests/unit/emulator-login.test.ts).
    const wrong = await exchange({ grant_type: "refresh_token" });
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

  it("lets PayPal Emulator's own in-process callers through — they hold no credentials", async () => {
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
    expect(at(details(res), 0).field).toBe(
      "/purchase_units/@reference_id=='default'/amount",
    );
  });

  // Every row is sandbox's answer to the same create, credentialed on
  // 2026-10-02 (#748): a well-formed decimal passes the 400 rules whatever
  // its places or sign, and the 422 rules answer it, the sign alone when
  // both apply. ".5" is a 201 there and here.
  const AMOUNT_422: Array<[string, string]> = [
    ["12.345", "DECIMAL_PRECISION"],
    ["12.3456789", "DECIMAL_PRECISION"],
    ["0.001", "DECIMAL_PRECISION"],
    ["-5.00", "CANNOT_BE_ZERO_OR_NEGATIVE"],
    ["-5.001", "CANNOT_BE_ZERO_OR_NEGATIVE"],
    ["-0.001", "CANNOT_BE_ZERO_OR_NEGATIVE"],
    ["0.000", "CANNOT_BE_ZERO_OR_NEGATIVE"],
  ];
  for (const [value, expected] of AMOUNT_422) {
    it(`answers amount.value ${value} with 422 ${expected}, as sandbox does`, async () => {
      const res = await create({
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value } }],
      });
      expect(res.status).toBe(422);
      expect(body(res).name).toBe("UNPROCESSABLE_ENTITY");
      expect(details(res).map((d) => [d.field, d.issue])).toEqual([
        ["/purchase_units/@reference_id=='default'/amount/value", expected],
      ]);
    });
  }

  it("creates an order for a value with no leading digit, as sandbox does", async () => {
    const res = await create({
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value: ".5" } }],
    });
    expect(res.status).toBe(201);
  });

  // Sandbox creates `"usd"` and `"Usd"` on every Orders v2 money object it
  // was probed on (the amount, a breakdown component, an item's
  // `unit_amount` and `tax`), reads every one back `"USD"`, and treats `usd`
  // beside `USD` as one currency (#741, credentialed, 2026-10-02).
  it("takes a currency code in either case and reads it back upper-cased", async () => {
    for (const code of ["usd", "Usd"]) {
      const res = await create({
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: code, value: "10.00" } }],
      });
      expect(res.status, code).toBe(201);
      const id = String(body(res).id);
      expect((await readUnit(id)).amount, code).toEqual({
        currency_code: "USD",
        value: "10.00",
      });
      expect((await store.getOrderById(id))?.currency, code).toBe("USD");
    }
  });

  it("upper-cases the breakdown and item codes, and counts usd and USD as one currency", async () => {
    const res = await create({
      intent: "CAPTURE",
      purchase_units: [
        {
          amount: {
            currency_code: "usd",
            value: "1.60",
            breakdown: {
              item_total: { currency_code: "USD", value: "1.00" },
              tax_total: { currency_code: "usd", value: "0.10" },
              shipping: { currency_code: "uSd", value: "0.50" },
            },
          },
          items: [
            {
              name: "Sticker",
              quantity: "1",
              unit_amount: { currency_code: "usd", value: "1.00" },
              tax: { currency_code: "usd", value: "0.10" },
            },
          ],
        },
      ],
    });
    expect(res.status).toBe(201);
    const unit = await readUnit(String(body(res).id));
    expect(unit.amount).toEqual({
      currency_code: "USD",
      value: "1.60",
      breakdown: {
        item_total: { currency_code: "USD", value: "1.00" },
        tax_total: { currency_code: "USD", value: "0.10" },
        shipping: { currency_code: "USD", value: "0.50" },
      },
    });
    expect(unit.items).toMatchObject([
      {
        unit_amount: { currency_code: "USD", value: "1.00" },
        tax: { currency_code: "USD", value: "0.10" },
      },
    ]);

    // Upper-casing is not blindness to the currency: `usd` beside `EUR` is
    // still two, which sandbox answers MULTI_CURRENCY_ORDER.
    const mixed = await create({
      intent: "CAPTURE",
      purchase_units: [
        {
          amount: {
            currency_code: "usd",
            value: "1.00",
            breakdown: { item_total: { currency_code: "EUR", value: "1.00" } },
          },
        },
      ],
    });
    expect(mixed.status).toBe(422);
    expect(details(mixed).map((d) => d.issue)).toEqual([
      "MULTI_CURRENCY_ORDER",
    ]);
  });

  type Money = { currency_code: string; value: string };
  type MoneyUnit = {
    amount: Money & { breakdown: { item_total: Money; tax_total: Money } };
    items: [{ name: string; quantity: string; unit_amount: Money; tax: Money }];
  };

  // Each money object this change widens, by the path the 400 names it and a
  // setter that puts the bad code on it in an otherwise valid unit. The
  // unit's own amount is not here: sandbox answers a digit, a symbol or a
  // space there with 422 INVALID_CURRENCY_CODE (#763), held below.
  const WIDENED_FIELDS: Array<
    [string, (unit: MoneyUnit, code: string) => void]
  > = [
    [
      "amount/breakdown/item_total",
      (u, code) => (u.amount.breakdown.item_total.currency_code = code),
    ],
    [
      "items/0/unit_amount",
      (u, code) => (u.items[0].unit_amount.currency_code = code),
    ],
    ["items/0/tax", (u, code) => (u.items[0].tax.currency_code = code)],
  ];

  for (const [path, setCode] of WIDENED_FIELDS) {
    it(`still refuses a code with a digit, a symbol or a blank on ${path}`, async () => {
      for (const code of ["us1", "US$", "U D", "   "]) {
        const unit: MoneyUnit = {
          amount: {
            currency_code: "USD",
            value: "1.10",
            breakdown: {
              item_total: { currency_code: "USD", value: "1.00" },
              tax_total: { currency_code: "USD", value: "0.10" },
            },
          },
          items: [
            {
              name: "Sticker",
              quantity: "1",
              unit_amount: { currency_code: "USD", value: "1.00" },
              tax: { currency_code: "USD", value: "0.10" },
            },
          ],
        };
        setCode(unit, code);
        const res = await create({ intent: "CAPTURE", purchase_units: [unit] });
        expect(res.status, code).toBe(400);
        expect(details(res), code).toMatchObject([
          {
            field: `/purchase_units/@reference_id=='default'/${path}/currency_code`,
            issue: "INVALID_PARAMETER_SYNTAX",
            // Echoed as sent: the upper-casing runs after the 400 rules.
            value: code,
          },
        ]);
      }
    });
  }

  // The whole input matrix for the two money fields, end to end through the
  // route rather than through either gate alone — because which gate answers
  // depends on the input (the published schema catches a length, the hand
  // rule catches an ISO-4217 violation the schema's catch-all pattern takes),
  // and a caller reads one 400 either way. `""` and `"   "` are the pair
  // `required` + `matches` let through between them before #224: one calling
  // a present blank absent, the other skipping it, and a code that is not a
  // code reaching the store to come back a 422 CURRENCY_MISMATCH.
  //
  // Orders v2 names the SHAPE, which is what sandbox answered the contract
  // suite for `currency_code: "US"` (INVALID_STRING_LENGTH, #219's runs) —
  // so the length rules keep their name here and only the FORMAT refusals are
  // the hand rule's INVALID_PARAMETER_SYNTAX. Subscriptions v1, measured the
  // other way in #228, answers INVALID_PARAMETER_VALUE for the same inputs;
  // that matrix lives in tests/unit/emulator-subscriptions-plans.test.ts.
  const CODE_MATRIX: Array<[string, unknown, string]> = [
    ["absent", undefined, "MISSING_REQUIRED_PARAMETER"],
    ["null", null, "MISSING_REQUIRED_PARAMETER"],
    // `""` is two characters short of `minLength: 3`, so the gate answers,
    // with the name Orders v2 was measured giving a length.
    ["empty", "", "INVALID_STRING_LENGTH"],
    ["whitespace", "   ", "INVALID_PARAMETER_SYNTAX"],
    // A scalar is checked as its text, the way sandbox deserializes it
    // (#313): `29` is the two-character `"29"` and `true` the
    // four-character `"true"`, which sandbox answered INVALID_STRING_LENGTH
    // with `value: "true"`.
    ["a number", 29, "INVALID_STRING_LENGTH"],
    ["a boolean", true, "INVALID_STRING_LENGTH"],
    // A digit, a symbol or a space inside passes this 400 and is a 422
    // INVALID_CURRENCY_CODE instead (#763): see the tests after this block.
    ["four characters", "USDD", "INVALID_STRING_LENGTH"],
  ];

  const VALUE_MATRIX: Array<[string, unknown, string]> = [
    ["absent", undefined, "MISSING_REQUIRED_PARAMETER"],
    ["null", null, "MISSING_REQUIRED_PARAMETER"],
    // `money.value` is `minLength: 0` here, so a blank fails the pattern
    // rather than a length.
    ["empty", "", "INVALID_PARAMETER_SYNTAX"],
    ["whitespace", "   ", "INVALID_PARAMETER_SYNTAX"],
    // A number is no refusal at all: sandbox takes `value: 10` as `"10"`
    // (#313), so it is the success test below rather than a row here.
    // `true` is the text `"true"`, which misses the money pattern.
    ["a boolean", true, "INVALID_PARAMETER_SYNTAX"],
    // Not a decimal at all, which sandbox refuses at 400 with this issue
    // (#663, #748). A decimal with too many places is a 422 instead: see
    // AMOUNT_422 above.
    ["a comma", "1,00", "INVALID_PARAMETER_SYNTAX"],
    ["letters", "abc", "INVALID_PARAMETER_SYNTAX"],
  ];

  for (const [field, matrix] of [
    ["currency_code", CODE_MATRIX],
    ["value", VALUE_MATRIX],
  ] as const) {
    for (const [name, value, issue] of matrix) {
      it(`answers ${name} on amount.${field} with ${issue}`, async () => {
        const amount: Record<string, unknown> =
          field === "currency_code"
            ? { value: "10.00" }
            : { currency_code: "USD" };
        if (value !== undefined) amount[field] = value;
        const res = await create({
          intent: "CAPTURE",
          purchase_units: [{ amount }],
        });
        expect(res.status).toBe(400);
        expect(details(res).map((d) => [d.field, d.issue])).toEqual([
          [`/purchase_units/@reference_id=='default'/amount/${field}`, issue],
        ]);
      });
    }
  }

  // ─── Currency codes sandbox refuses (#763) ─────────────────────────────────
  //
  // Credentialed on 2026-10-02 against the contract app's account, body
  // `{"intent":"CAPTURE","purchase_units":[{"amount":{"currency_code":
  // <code>,"value":"10"}}]}`, except `us1`, `US$` and `U D`, which were
  // sent with `"value":"1.00"` (the issue's comment). A row sandbox answered
  // as written says nothing more; a row the emulator answers by inference
  // starts `inferred:` and names what it rests on.
  const UNIT = "/purchase_units/@reference_id=='default'";

  function inCurrency(currency_code: string, value = "10") {
    return create({
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code, value } }],
    });
  }

  it.each([
    ..."AUD BRL CAD CHF CZK DKK EUR GBP HKD HUF ILS JPY".split(" "),
    ..."MXN MYR NOK NZD PHP PLN RUB SEK SGD THB TWD USD".split(" "),
  ])(
    "happy path: creates an order in %s, a code the account takes",
    async (code) => {
      const res = await inCurrency(code);
      expect(res.status).toBe(201);
      expect(
        at(body(res).purchase_units as Array<{ amount: unknown }>, 0),
      ).toMatchObject({ amount: { currency_code: code } });
    },
  );

  it.each([
    ["a code ISO-4217 never had", "XYZ", "10"],
    ["a crypto ticker", "BTC", "10"],
    ["an ISO code sandbox's runtime does not know", "UYW", "10"],
    ["a digit", "us1", "1.00"],
    ["a symbol", "US$", "1.00"],
    ["a space inside", "U D", "1.00"],
    [
      "inferred: an unknown code in lower case, echoed as sent, read case-blind as `usd` is (#741)",
      "xyz",
      "10",
    ],
  ])(
    "boundary: refuses %s (%s) with 422 INVALID_CURRENCY_CODE",
    async (_name, code, value) => {
      const res = await inCurrency(code, value);
      expect(res.status).toBe(422);
      expect(body(res).name).toBe("UNPROCESSABLE_ENTITY");
      expect(details(res)).toEqual([
        {
          field: `${UNIT}/amount/currency_code`,
          value: code,
          issue: "INVALID_CURRENCY_CODE",
          description:
            "Currency code is invalid. Please refer https://developer.paypal.com/docs/integration/direct/rest/currency-codes/ for list of supported currency codes.",
        },
      ]);
    },
  );

  it.each([
    ["INR", "INR"],
    ["ZAR", "ZAR"],
    ["AED", "AED"],
    ["KRW", "KRW"],
    ["DEM", "DEM"],
    ["CNY", "CNY"],
    ["inferred: inr, read case-blind as `usd` is (#741)", "inr"],
  ])(
    "boundary: refuses %s, an ISO code the account does not take, with 422 CURRENCY_NOT_SUPPORTED and no field",
    async (_name, code) => {
      const res = await inCurrency(code);
      expect(res.status).toBe(422);
      expect(body(res).name).toBe("UNPROCESSABLE_ENTITY");
      expect(details(res)).toEqual([
        {
          issue: "CURRENCY_NOT_SUPPORTED",
          description:
            "Currency code is not currently supported. Please refer https://developer.paypal.com/docs/integration/direct/rest/currency-codes/ for list of supported currency codes.",
        },
      ]);
    },
  );

  it.each([
    ["XAU", "XAU", "10"],
    ["XXX", "XXX", "10"],
    ["inferred: XAU with zero decimals, from XAU `10`", "XAU", "10.00"],
    [
      "inferred: XAG, from the `java.util.Currency` set with no minor unit",
      "XAG",
      "1",
    ],
  ])(
    "boundary: refuses %s (%s %s), a code with no minor unit, with DECIMALS_NOT_SUPPORTED alone",
    async (_name, code, value) => {
      const res = await inCurrency(code, value);
      expect(res.status).toBe(422);
      expect(details(res).map((d) => [d.field, d.issue])).toEqual([
        [`${UNIT}/amount/value`, "DECIMALS_NOT_SUPPORTED"],
      ]);
    },
  );

  it("inferred: a zero XAU amount is refused for the floor, not its decimals, as a zero total is in every currency (#748)", async () => {
    const res = await inCurrency("XAU", "0");
    expect(details(res).map((d) => d.issue)).toEqual([
      "CANNOT_BE_ZERO_OR_NEGATIVE",
    ]);
  });

  it("boundary: three blanks stay the 400 they were, where sandbox answers 500", async () => {
    const res = await inCurrency("   ");
    expect(res.status).toBe(400);
    expect(details(res).map((d) => [d.field, d.issue])).toEqual([
      [`${UNIT}/amount/currency_code`, "INVALID_PARAMETER_SYNTAX"],
    ]);
  });

  // The order between the layers. One ordering is measured: the decimals
  // rule answers before CURRENCY_NOT_SUPPORTED (sandbox's XAU "10" answer).
  // Every row below is inferred. A 400 before a 422 is the emulator's own
  // layering, and no body breaking both was sent to sandbox. An unknown
  // code answers before the value's rules because a value's decimals are
  // its currency's, and the floor and the sums are read the same way as the
  // decimals against CURRENCY_NOT_SUPPORTED. The contract steps `create an
  // order in an unknown currency with three decimals` and `... in an
  // unsupported currency with three decimals` measure two of these rows on
  // the next credentialed run; the others stay unmeasured.
  it.each([
    [
      "an unknown code beside a value that is not money",
      "XYZ",
      "abc",
      400,
      [[`${UNIT}/amount/value`, "INVALID_PARAMETER_SYNTAX"]],
    ],
    [
      "an unknown code beside three decimals",
      "XYZ",
      "12.345",
      422,
      [[`${UNIT}/amount/currency_code`, "INVALID_CURRENCY_CODE"]],
    ],
    [
      "an unknown code beside a negative value",
      "XYZ",
      "-5.00",
      422,
      [[`${UNIT}/amount/currency_code`, "INVALID_CURRENCY_CODE"]],
    ],
    [
      "an unsupported code beside three decimals",
      "INR",
      "12.345",
      422,
      [[`${UNIT}/amount/value`, "DECIMAL_PRECISION"]],
    ],
    [
      "an unsupported code beside a zero value",
      "INR",
      "0",
      422,
      [[`${UNIT}/amount/value`, "CANNOT_BE_ZERO_OR_NEGATIVE"]],
    ],
  ] as const)(
    "inferred precedence: %s answers one layer",
    async (_name, code, value, status, expected) => {
      const res = await inCurrency(code, value);
      expect(res.status).toBe(status);
      expect(details(res).map((d) => [d.field, d.issue])).toEqual(expected);
    },
  );

  it("inferred precedence: an unsupported code beside a breakdown that does not add up answers the sum", async () => {
    const res = await create({
      intent: "CAPTURE",
      purchase_units: [
        {
          amount: {
            currency_code: "INR",
            value: "10.00",
            breakdown: { item_total: { currency_code: "INR", value: "9.00" } },
          },
        },
      ],
    });
    expect(details(res).map((d) => [d.field, d.issue])).toEqual([
      [`${UNIT}/amount/value`, "AMOUNT_MISMATCH"],
    ]);
  });

  // Unmeasured (#1005): the answers ORDERS_PART_CURRENCIES records in
  // lib/emulator/compatibility-matrix.ts, held here until a credentialed run
  // of the contract steps that send the same bodies measures sandbox's.
  // The bodies are the contract steps' (unmeasuredCurrencySteps in
  // tests/contract/support/scenarios.ts): every other money field USD and
  // every sum adding up, so the code under test is the only thing wrong.
  const PART_BODIES = {
    item_total: (code: string) => ({
      amount: {
        currency_code: "USD",
        value: "10.00",
        breakdown: { item_total: { currency_code: code, value: "10.00" } },
      },
    }),
    unit_amount: (code: string) => ({
      amount: {
        currency_code: "USD",
        value: "10.00",
        breakdown: { item_total: usd("10.00") },
      },
      items: [
        {
          name: "Item",
          quantity: "1",
          unit_amount: { currency_code: code, value: "10.00" },
        },
      ],
    }),
    tax: (code: string) => ({
      amount: {
        currency_code: "USD",
        value: "11.00",
        breakdown: { item_total: usd("10.00"), tax_total: usd("1.00") },
      },
      items: [
        {
          name: "Item",
          quantity: "1",
          unit_amount: usd("10.00"),
          tax: { currency_code: code, value: "1.00" },
        },
      ],
    }),
  } as const;
  const PART_FIELDS = {
    item_total: `${UNIT}/amount/breakdown/item_total/currency_code`,
    unit_amount: `${UNIT}/items/0/unit_amount/currency_code`,
    tax: `${UNIT}/items/0/tax/currency_code`,
  } as const;
  it.each([
    ["item_total", "us1", 400, "INVALID_PARAMETER_SYNTAX"],
    ["item_total", "XYZ", 422, "MULTI_CURRENCY_ORDER"],
    ["item_total", "INR", 422, "MULTI_CURRENCY_ORDER"],
    ["unit_amount", "us1", 400, "INVALID_PARAMETER_SYNTAX"],
    ["unit_amount", "XYZ", 422, "MULTI_CURRENCY_ORDER"],
    ["unit_amount", "INR", 422, "MULTI_CURRENCY_ORDER"],
    ["tax", "us1", 400, "INVALID_PARAMETER_SYNTAX"],
    ["tax", "XYZ", 422, "MULTI_CURRENCY_ORDER"],
    ["tax", "INR", 422, "MULTI_CURRENCY_ORDER"],
  ] as const)(
    "boundary: %s in %s beside a USD amount answers the part's own rule, not the unit amount's",
    async (where, code, status, expected) => {
      const res = await create({
        intent: "CAPTURE",
        purchase_units: [PART_BODIES[where](code)],
      });
      expect(res.status).toBe(status);
      expect(details(res).map((d) => [d.field, d.issue])).toEqual([
        [PART_FIELDS[where], expected],
      ]);
    },
  );

  it("answers a structure on either money field as the parser's refusal, by index", async () => {
    // An object or array where the document says string fails PayPal's
    // deserializer: Orders v2 answers `/purchase_units/0/amount/currency_code
    // MALFORMED_REQUEST_JSON` alone, indexed rather than by reference_id
    // (#662, credentialed).
    for (const field of ["currency_code", "value"] as const) {
      for (const structure of [{ code: "USD" }, ["USD"]]) {
        const res = await create({
          intent: "CAPTURE",
          purchase_units: [
            {
              amount: {
                currency_code: "USD",
                value: "10.00",
                [field]: structure,
              },
            },
          ],
        });
        expect(res.status).toBe(400);
        expect(details(res).map((d) => [d.field, d.issue])).toEqual([
          [`/purchase_units/0/amount/${field}`, "MALFORMED_REQUEST_JSON"],
        ]);
      }
    }
  });

  it("takes a number on amount.value as the text PayPal keeps of it", async () => {
    // Sandbox accepts `amount.value: 10` on this create (#313,
    // credentialed): its deserializer reads a number into a string field
    // and validates the text. So the order is the one `"10"` creates.
    const amountOf = async (value: unknown) => {
      const res = await create({
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value } }],
      });
      expect(res.status).toBe(201);
      const [unit] = body(res).purchase_units as Array<{ amount: unknown }>;
      return unit?.amount;
    };
    expect(await amountOf(10)).toEqual(await amountOf("10"));
  });

  it("reports a missing value and a missing currency together", async () => {
    const res = await create({
      intent: "CAPTURE",
      purchase_units: [{ amount: {} }],
    });
    expect(res.status).toBe(400);
    // PayPal's `money` schema lists `currency_code` before `value`, and the
    // emulator now validates against that document, so its order is the
    // spec's (openapi/checkout_orders_v2.json, `components.schemas.money`).
    expect(details(res).map((d) => d.field)).toEqual([
      "/purchase_units/@reference_id=='default'/amount/currency_code",
      "/purchase_units/@reference_id=='default'/amount/value",
    ]);
  });

  it("addresses the failing unit by its own reference_id, like PayPal", async () => {
    const res = await create({
      intent: "CAPTURE",
      purchase_units: [{ reference_id: "seat-upgrade" }],
    });
    expect(at(details(res), 0).field).toBe(
      "/purchase_units/@reference_id=='seat-upgrade'/amount",
    );
  });

  it("creates a CREATED order with self, approve, edit and capture links", async () => {
    const res = await create({
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "EUR", value: "42.50" } }],
    });
    expect(res.status).toBe(201);
    const order = body(res);
    expect(order.status).toBe("CREATED");
    expect(order.intent).toBe("CAPTURE");
    const links = order.links as Array<{ rel: string; href: string }>;
    // `update` is PayPal's rel for the PATCH link — the rel sandbox answers
    // with (issue #218 C, which corrected the `edit` of #43). It appears
    // while the order is still patchable, between approve and capture.
    expect(links.map((l) => l.rel)).toEqual([
      "self",
      "approve",
      "update",
      "capture",
    ]);
    expect(at(links, 1).href).toContain(`token=${order.id}`);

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
    expect(at(details(res), 0).description).toContain(`/approve?token=${id}`);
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
    expect(at(details(res), 0).description).toContain("COMPLETED");
  });

  it("refuses to capture an AUTHORIZE-intent order, pointing at /authorize", async () => {
    const id = await approvedOrder("22.00", "AUTHORIZE");
    const res = await capture(id);
    expect(res.status).toBe(422);
    expect(details(res)[0]).toMatchObject({
      issue: "ACTION_DOES_NOT_MATCH_INTENT",
      location: "body",
    });
    expect(at(details(res), 0).description).toContain(
      `/v2/checkout/orders/${id}/authorize`,
    );
  });

  it("404s an unknown order id", async () => {
    const res = await capture("ORD-GHOST1");
    expect(res.status).toBe(404);
    expect(body(res).name).toBe("RESOURCE_NOT_FOUND");
    expect(at(details(res), 0).issue).toBe("INVALID_RESOURCE_ID");
  });

  it("sends PAYMENT.CAPTURE.COMPLETED then CHECKOUT.ORDER.COMPLETED for one completed capture, both signed", async () => {
    const id = await approvedOrder("23.00");
    expect((await capture(id)).status).toBe(201);

    const delivered = await deliveredFor(id, [
      CAPTURE_COMPLETED,
      ORDER_COMPLETED,
    ]);
    expect(delivered.map((event) => event.type).sort()).toEqual(
      [CAPTURE_COMPLETED, ORDER_COMPLETED].sort(),
    );
    // Emitted one after the other, so the feed never records the order's
    // event before the capture's.
    const [first, second] = [CAPTURE_COMPLETED, ORDER_COMPLETED].map(
      (type) => delivered.find((event) => event.type === type)?.receivedAt,
    );
    expect(String(first) <= String(second)).toBe(true);

    const captureEvent = envelopeOf(delivered, CAPTURE_COMPLETED);
    const orderEvent = envelopeOf(delivered, ORDER_COMPLETED);
    expect(orderEvent.resource_type).toBe("checkout-order");
    expect(orderEvent.resource.id).toBe(id);
    expect(orderEvent.resource.status).toBe("COMPLETED");
    // A wallet order names the PayPal account that paid, and no card.
    expect(orderEvent.resource.payer).toEqual({
      email_address: "buyer@personal.example.com",
    });
    expect(orderEvent.resource.payment_source).toBeUndefined();
    const units = orderEvent.resource.purchase_units as Array<{
      payments: { captures: Array<Record<string, unknown>> };
    }>;
    const inner = at(at(units, 0).payments.captures, 0);
    for (const field of ["id", "amount", "final_capture"]) {
      expect(inner[field], field).toEqual(captureEvent.resource[field]);
    }
    expect(inner.id).toBe(`CAP-${id.slice(4)}`);

    for (const event of delivered) {
      expect(await verificationOf(event), event.type).toBe("SUCCESS");
    }
  });
});

// ─── A card charged in its create call ───────────────────────────────────────

describe("POST /v2/checkout/orders — a card charged in the create call", () => {
  function chargeCard(value: string, name: string): Promise<EmulatorResponse> {
    return call("POST", ["v2", "checkout", "orders"], {
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value } }],
      payment_source: {
        card: { number: "4012888888881881", expiry: "2030-01", name },
      },
    });
  }

  it("sends PAYMENT.CAPTURE.COMPLETED and CHECKOUT.ORDER.COMPLETED for a charged card", async () => {
    const res = await chargeCard("24.00", "Ada Lovelace");
    expect(res.status).toBe(201);
    const id = String(body(res).id);

    expect(
      await deliveredTypes(id, [CAPTURE_COMPLETED, ORDER_COMPLETED]),
    ).toEqual([CAPTURE_COMPLETED, ORDER_COMPLETED].sort());
    const delivered = await deliveredFor(id, [ORDER_COMPLETED]);
    const order = envelopeOf(delivered, ORDER_COMPLETED).resource;
    expect(order.id).toBe(id);
    // The card paid, so no PayPal account did: no `payer`, and the card is
    // named in `payment_source`, as the create's own answer has it.
    expect(order.payer).toBeUndefined();
    expect(order.payment_source).toEqual(body(res).payment_source);
    expect(order.payment_source).toHaveProperty("card");
  });

  it("boundary: a card declined in the create call sends PAYMENT.CAPTURE.DENIED only", async () => {
    const res = await chargeCard("25.00", "CCREJECT-REFUSED");
    expect(res.status).toBe(201);
    expect(firstCapture(res).status).toBe("DECLINED");

    expect(
      await deliveredTypes(String(body(res).id), ["PAYMENT.CAPTURE.DENIED"]),
    ).toEqual(["PAYMENT.CAPTURE.DENIED"]);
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

  it("boundary: .19 sends no webhook at all", async () => {
    const id = await approvedOrder("10.19");
    expect((await capture(id)).status).toBe(422);
    expect(await webhooks.getEventsForResources([id], 50)).toEqual([]);
  });

  for (const [value, refused] of [
    ["10.29", 429],
    ["10.59", 500],
  ] as const) {
    it(`boundary: ${value} sends nothing on the refused ${refused}, then both completion events on the retry`, async () => {
      const id = await approvedOrder(value);
      expect((await capture(id)).status).toBe(refused);
      expect(await webhooks.getEventsForResources([id], 50)).toEqual([]);

      expect((await capture(id)).status).toBe(201);
      expect(
        await deliveredTypes(id, [CAPTURE_COMPLETED, ORDER_COMPLETED]),
      ).toEqual([CAPTURE_COMPLETED, ORDER_COMPLETED].sort());
    });
  }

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

  it("boundary: .09 sends PAYMENT.CAPTURE.DENIED only, never CHECKOUT.ORDER.COMPLETED", async () => {
    const id = await approvedOrder("11.09");
    expect((await capture(id)).status).toBe(201);
    expect(await deliveredTypes(id, ["PAYMENT.CAPTURE.DENIED"])).toEqual([
      "PAYMENT.CAPTURE.DENIED",
    ]);
  });

  it(".49 returns a PENDING capture with reason ECHECK, still unsettled", async () => {
    const id = await approvedOrder("10.49");
    const res = await capture(id);
    expect(res.status).toBe(201);
    expect(firstCapture(res).status).toBe("PENDING");
    expect(firstCapture(res).status_details).toEqual({ reason: "ECHECK" });
    expect((await store.getOrderById(id))?.status).toBe("PENDING_SETTLEMENT");
  });

  it("boundary: .49 sends PAYMENT.CAPTURE.PENDING only, never CHECKOUT.ORDER.COMPLETED", async () => {
    const id = await approvedOrder("11.49");
    expect((await capture(id)).status).toBe(201);
    expect(await deliveredTypes(id, ["PAYMENT.CAPTURE.PENDING"])).toEqual([
      "PAYMENT.CAPTURE.PENDING",
    ]);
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

  it(".79 still sends both completion events beside its dispute", async () => {
    const id = await approvedOrder("11.79");
    expect((await capture(id)).status).toBe(201);
    const types = await deliveredTypes(id, [
      CAPTURE_COMPLETED,
      ORDER_COMPLETED,
    ]);
    expect(types.filter((type) => type === ORDER_COMPLETED)).toHaveLength(1);
    await vi.waitFor(async () => {
      expect(
        (await disputeStore.getDisputes()).some((d) => d.orderId === id),
      ).toBe(true);
    });
  });
});

// ─── Refunds ─────────────────────────────────────────────────────────────────

describe("POST /v2/payments/captures/{id}/refund", () => {
  /** A captured order, ready to refund. Returns [orderId, captureId]. */
  async function captured(
    value: string,
    currency = "USD",
  ): Promise<[string, string]> {
    const id = await approvedOrder(value, "CAPTURE", currency);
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
    expect(at(details(res), 0).description).toContain("5.00 USD");
    expect(linkShape(res)).toStrictEqual({ rel: "information_link" });
  });

  it("refuses a refund once the capture is fully refunded", async () => {
    const [, captureId] = await captured("31.00");
    expect((await refund(captureId)).status).toBe(201);

    const res = await refund(captureId);
    expect(res.status).toBe(422);
    expect(issue(res)).toBe("CAPTURE_FULLY_REFUNDED");
    expect(linkShape(res)).toStrictEqual({ rel: "information_link" });
  });

  it("keeps offering the refund link on a fully refunded capture, as sandbox does (#771)", async () => {
    // Measured on sandbox 2026-10-29: the REFUNDED capture's read and the
    // capture inside its order's read both carry self, refund and up, and
    // following `refund` is then refused. The link names the call.
    const [id, captureId] = await captured("33.00");
    expect((await refund(captureId)).status).toBe(201);

    const rels = (resource: Record<string, unknown>): string[] =>
      (resource.links as Array<{ rel: string }>).map((link) => link.rel);
    const read = await call("GET", ["v2", "payments", "captures", captureId]);
    expect(read.status).toBe(200);
    expect(body(read).status).toBe("REFUNDED");
    expect(rels(body(read))).toEqual(["self", "refund", "up"]);
    const order = await call("GET", ["v2", "checkout", "orders", id]);
    expect(rels(firstCapture(order))).toEqual(["self", "refund", "up"]);

    expect(issue(await refund(captureId))).toBe("CAPTURE_FULLY_REFUNDED");
  });

  it("refuses a zero or negative refund amount", async () => {
    const [, captureId] = await captured("32.00");
    for (const value of ["0.00", "-5.00"]) {
      const res = await refund(captureId, { currency_code: "USD", value });
      expect(res.status).toBe(422);
      expect(issue(res)).toBe("CANNOT_BE_ZERO_OR_NEGATIVE");
      expect(linkShape(res)).toStrictEqual({ rel: "information_link" });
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

  // ── Precision and currency (#842) ──────────────────────────────────────
  //
  // Measured credentialed against sandbox on 2026-10-08 (#842), on a USD
  // 25.00 capture a card create made:
  //   "0.001", "10.005", "30.005"      → 422 DECIMAL_PRECISION, `field`
  //                                      "/amount/value", the `value` as
  //                                      sent, `location` "body"
  //   EUR "10.005"                      → 422 DECIMAL_PRECISION (wins)
  //   EUR "1.00", EUR "30.00"           → 422 REFUND_CAPTURE_CURRENCY_MISMATCH,
  //                                      no `field`, `value` or `location`
  //   "0.000", "-0.001"                 → 422 CANNOT_BE_ZERO_OR_NEGATIVE
  //   "usd" "1.00", "10.5", "10.50"     → 201, read back "USD", "10.50"
  //   no amount                         → 201, the remainder
  // Every refusal carried one `information_link` with neither `method` nor
  // `encType`, and the capture read COMPLETED after them.
  describe("amount precision and currency", () => {
    const DECIMAL_PRECISION_DESCRIPTION =
      "The value of the field should not be more than two decimal places.";

    /**
     * The `amount.value` of every PAYMENT.CAPTURE.REFUNDED stored for the
     * order, oldest first.
     */
    async function refundWebhookValues(orderId: string): Promise<string[]> {
      const events = await webhooks.getEventsForResources([orderId], 50);
      return events
        .filter((event) => event.type === "PAYMENT.CAPTURE.REFUNDED")
        .map((event) => {
          const payload = JSON.parse(event.rawBody) as {
            resource?: { amount?: { value?: string } };
          };
          return String(payload.resource?.amount?.value);
        });
    }

    /**
     * Proves the refusals before it fired nothing: webhooks are
     * fire-and-forget, so an absence read straight after a refusal proves
     * nothing. Refund `next` (USD "10.00" unless a test names another), wait
     * for ITS webhook, and then it must be the only refund webhook the order
     * has. Compared as numbers: how the emulator writes a JPY value is
     * #877's, not these tests'.
     */
    async function expectOnlyTheNextRefundFires(
      id: string,
      captureId: string,
      next: { currency_code: string; value: string } = {
        currency_code: "USD",
        value: "10.00",
      },
    ): Promise<void> {
      const res = await refund(captureId, next);
      expect(res.status).toBe(201);
      await vi.waitFor(async () => {
        expect(await refundWebhookValues(id)).toHaveLength(1);
      });
      expect((await refundWebhookValues(id)).map(Number)).toEqual([
        Number(next.value),
      ]);
    }

    it("happy path: a USD 10.00 refund on a USD 25.00 capture answers 201 and PARTIALLY_REFUNDED", async () => {
      const [id, captureId] = await captured("25.00");
      const res = await refund(captureId, {
        currency_code: "USD",
        value: "10.00",
      });
      expect(res.status).toBe(201);
      expect(body(res).amount).toEqual({
        currency_code: "USD",
        value: "10.00",
      });
      expect(await store.getOrderById(id)).toMatchObject({
        status: "PARTIALLY_REFUNDED",
        refundedAmount: 10,
      });
    });

    it.each(["0.001", "10.005"])(
      "boundary: %s, more than two decimals, is refused DECIMAL_PRECISION before any rounding, moving nothing and firing no webhook",
      async (value) => {
        const [id, captureId] = await captured("25.00");
        const res = await refund(captureId, { currency_code: "USD", value });
        expect(res.status).toBe(422);
        expect(details(res)).toStrictEqual([
          {
            field: "/amount/value",
            value,
            location: "body",
            issue: "DECIMAL_PRECISION",
            description: DECIMAL_PRECISION_DESCRIPTION,
          },
        ]);
        expect(linkShape(res)).toStrictEqual({ rel: "information_link" });

        const order = await store.getOrderById(id);
        expect(order?.status).toBe("COMPLETED");
        expect(order?.refundedAmount ?? 0).toBe(0);
        await expectOnlyTheNextRefundFires(id, captureId);
      },
    );

    it("boundary: 0.001 sent as a JSON number is refused DECIMAL_PRECISION too, echoing its text", async () => {
      const [id, captureId] = await captured("25.00");
      const res = await refund(captureId, {
        currency_code: "USD",
        value: 0.001,
      });
      expect(res.status).toBe(422);
      expect(details(res)).toStrictEqual([
        {
          field: "/amount/value",
          value: "0.001",
          location: "body",
          issue: "DECIMAL_PRECISION",
          description: DECIMAL_PRECISION_DESCRIPTION,
        },
      ]);
      const order = await store.getOrderById(id);
      expect(order?.status).toBe("COMPLETED");
      expect(order?.refundedAmount ?? 0).toBe(0);
      await expectOnlyTheNextRefundFires(id, captureId);
    });

    it.each(["10.5", "10.50"])(
      "boundary: %s, one or two decimals, is accepted for USD and answered as 10.50",
      async (value) => {
        const [id, captureId] = await captured("25.00");
        const res = await refund(captureId, { currency_code: "USD", value });
        expect(res.status).toBe(201);
        expect(body(res).amount).toEqual({
          currency_code: "USD",
          value: "10.50",
        });
        expect(await store.getOrderById(id)).toMatchObject({
          status: "PARTIALLY_REFUNDED",
          refundedAmount: 10.5,
        });
      },
    );

    it("boundary: a EUR amount on a USD capture is refused REFUND_CAPTURE_CURRENCY_MISMATCH, moving nothing and firing no webhook", async () => {
      const [id, captureId] = await captured("25.00");
      const res = await refund(captureId, {
        currency_code: "EUR",
        value: "1.00",
      });
      expect(res.status).toBe(422);
      expect(details(res)).toStrictEqual([
        {
          issue: "REFUND_CAPTURE_CURRENCY_MISMATCH",
          description: "Refund must be in the same currency as the capture",
        },
      ]);
      expect(linkShape(res)).toStrictEqual({ rel: "information_link" });

      const order = await store.getOrderById(id);
      expect(order?.status).toBe("COMPLETED");
      expect(order?.refundedAmount ?? 0).toBe(0);
      await expectOnlyTheNextRefundFires(id, captureId);
    });

    it("boundary: no amount after a refused EUR refund still refunds the full remainder", async () => {
      const [id, captureId] = await captured("25.00");
      expect(
        (await refund(captureId, { currency_code: "EUR", value: "1.00" }))
          .status,
      ).toBe(422);

      const res = await refund(captureId);
      expect(res.status).toBe(201);
      expect(body(res).amount).toEqual({
        currency_code: "USD",
        value: "25.00",
      });
      expect(await store.getOrderById(id)).toMatchObject({
        status: "REFUNDED",
        refundedAmount: 25,
      });
    });

    it("boundary: lower-case usd is the capture's currency, as at sandbox", async () => {
      const [, captureId] = await captured("25.00");
      const res = await refund(captureId, {
        currency_code: "usd",
        value: "1.00",
      });
      expect(res.status).toBe(201);
      expect(body(res).amount).toEqual({ currency_code: "USD", value: "1.00" });
    });

    it.each([
      [
        "zero with three decimals is the floor's, not precision's",
        "USD",
        "0.000",
        "CANNOT_BE_ZERO_OR_NEGATIVE",
      ],
      [
        "negative with three decimals is the floor's",
        "USD",
        "-0.001",
        "CANNOT_BE_ZERO_OR_NEGATIVE",
      ],
      [
        "three decimals in the wrong currency is precision's",
        "EUR",
        "10.005",
        "DECIMAL_PRECISION",
      ],
      [
        "three decimals over the remaining balance is precision's",
        "USD",
        "30.005",
        "DECIMAL_PRECISION",
      ],
      [
        "the wrong currency over the remaining balance is the mismatch's",
        "EUR",
        "30.00",
        "REFUND_CAPTURE_CURRENCY_MISMATCH",
      ],
    ])(
      "boundary: %s, in sandbox's order",
      async (_boundary, currency_code, value, expected) => {
        const [id, captureId] = await captured("25.00");
        const res = await refund(captureId, { currency_code, value });
        expect(res.status).toBe(422);
        expect(details(res).map((detail) => key(detail, "issue"))).toEqual([
          expected,
        ]);
        expect((await store.getOrderById(id))?.status).toBe("COMPLETED");
      },
    );

    // ── Decimals a currency does not take (#912) ─────────────────────────
    //
    // Measured credentialed against sandbox on 2026-10-09 (#912), on card
    // captures of JPY 1000, USD 100.00, HUF 1000 and TWD 1000:
    //   JPY "10.5", "10.50", "0.5", "0.001", "10.005", "10.000",
    //   "10.0000", "5000.5", "jpy" "10.5" and the JSON number 10.5; HUF
    //   and TWD "10.5" and "10.000"    → 422 DECIMALS_NOT_SUPPORTED on
    //                                     "/amount/value", the `value` as
    //                                     sent, `location` "body"
    //   JPY "0.000", "0.0", "-0.5"     → 422 CANNOT_BE_ZERO_OR_NEGATIVE
    //   JPY "10", "10.0", "10.00", HUF and TWD "10.0", no amount → 201
    //   JPY "10.5" on the USD capture  → 422 DECIMALS_NOT_SUPPORTED
    //   USD "10.5", JPY "10" across    → 422 REFUND_CAPTURE_CURRENCY_MISMATCH
    //   USD "10.000" on the JPY capture; USD "10.000", "1.230", "10.050",
    //   "1.000", "0.010", "0.100", "12.3400", "200.000" and EUR "10.000"
    //   on the USD capture             → 422 DECIMAL_PRECISION
    // So the refund amount's own currency decides, before the currency
    // check, and unlike Orders v2 create three USD places ending in zero
    // are DECIMAL_PRECISION here. Every refusal carried one
    // `information_link` with neither `method` nor `encType`.
    const DECIMALS_NOT_SUPPORTED_DESCRIPTION =
      "Currency does not support decimals. Please refer to " +
      "https://developer.paypal.com/docs/integration/direct/rest/currency-codes/ " +
      "for more information";

    it("happy path: no amount refunds a JPY 1000 capture in full", async () => {
      const [id, captureId] = await captured("1000", "JPY");
      const res = await refund(captureId);
      expect(res.status).toBe(201);
      expect(
        key(body(res).amount as Record<string, unknown>, "currency_code"),
      ).toBe("JPY");
      expect(await store.getOrderById(id)).toMatchObject({
        status: "REFUNDED",
        refundedAmount: 1000,
      });
    });

    it.each([
      ["JPY", "10"],
      ["JPY", "10.0"],
      ["JPY", "10.00"],
      ["HUF", "10.0"],
      ["TWD", "10.0"],
    ])(
      "boundary: %s %s, a whole amount, is refunded",
      async (currency_code, value) => {
        const [id, captureId] = await captured("1000", currency_code);
        const res = await refund(captureId, { currency_code, value });
        expect(res.status).toBe(201);
        const amount = body(res).amount as Record<string, unknown>;
        expect(key(amount, "currency_code")).toBe(currency_code);
        expect(Number(key(amount, "value"))).toBe(10);
        expect(await store.getOrderById(id)).toMatchObject({
          status: "PARTIALLY_REFUNDED",
          refundedAmount: 10,
        });
      },
    );

    it.each([
      ["JPY", "10.5", "a fraction"],
      ["JPY", "10.50", "two places, one non-zero"],
      ["JPY", "0.5", "a fraction under one"],
      ["JPY", "0.001", "three places, not DECIMAL_PRECISION"],
      ["JPY", "10.005", "three places, not DECIMAL_PRECISION"],
      ["JPY", "10.000", "three zero places"],
      ["JPY", "10.0000", "four zero places"],
      ["JPY", "5000.5", "over the remaining balance too"],
      ["jpy", "10.5", "a lower-case code"],
      ["HUF", "10.5", "a fraction"],
      ["HUF", "10.000", "three zero places"],
      ["TWD", "10.5", "a fraction"],
      ["TWD", "10.000", "three zero places"],
    ])(
      "boundary: %s %s, %s, is refused DECIMALS_NOT_SUPPORTED, moving nothing and firing no webhook",
      async (currency_code, value) => {
        const currency = currency_code.toUpperCase();
        const [id, captureId] = await captured("1000", currency);
        const res = await refund(captureId, { currency_code, value });
        expect(res.status).toBe(422);
        expect(details(res)).toStrictEqual([
          {
            field: "/amount/value",
            value,
            location: "body",
            issue: "DECIMALS_NOT_SUPPORTED",
            description: DECIMALS_NOT_SUPPORTED_DESCRIPTION,
          },
        ]);
        expect(linkShape(res)).toStrictEqual({ rel: "information_link" });

        const order = await store.getOrderById(id);
        expect(order?.status).toBe("COMPLETED");
        expect(order?.refundedAmount ?? 0).toBe(0);
        await expectOnlyTheNextRefundFires(id, captureId, {
          currency_code: currency,
          value: "10",
        });
      },
    );

    it("boundary: JPY 10.5 sent as a JSON number is refused DECIMALS_NOT_SUPPORTED too, echoing its text", async () => {
      const [id, captureId] = await captured("1000", "JPY");
      const res = await refund(captureId, {
        currency_code: "JPY",
        value: 10.5,
      });
      expect(res.status).toBe(422);
      expect(
        details(res).map((detail) => [detail.issue, detail.value]),
      ).toEqual([["DECIMALS_NOT_SUPPORTED", "10.5"]]);
      expect((await store.getOrderById(id))?.refundedAmount ?? 0).toBe(0);
    });

    it.each([
      [
        "zero with three places is the floor's",
        "JPY",
        "1000",
        "JPY",
        "0.000",
        "CANNOT_BE_ZERO_OR_NEGATIVE",
      ],
      [
        "zero with one place is the floor's",
        "JPY",
        "1000",
        "JPY",
        "0.0",
        "CANNOT_BE_ZERO_OR_NEGATIVE",
      ],
      [
        "a negative fraction is the floor's",
        "JPY",
        "1000",
        "JPY",
        "-0.5",
        "CANNOT_BE_ZERO_OR_NEGATIVE",
      ],
      [
        "JPY decimals on a USD capture are the currency's, not the mismatch's",
        "USD",
        "25.00",
        "JPY",
        "10.5",
        "DECIMALS_NOT_SUPPORTED",
      ],
      [
        "whole yen on a USD capture is the mismatch's",
        "USD",
        "25.00",
        "JPY",
        "10",
        "REFUND_CAPTURE_CURRENCY_MISMATCH",
      ],
      [
        "USD decimals on a JPY capture are the mismatch's",
        "JPY",
        "1000",
        "USD",
        "10.5",
        "REFUND_CAPTURE_CURRENCY_MISMATCH",
      ],
      [
        "three USD places on a JPY capture are precision's",
        "JPY",
        "1000",
        "USD",
        "10.000",
        "DECIMAL_PRECISION",
      ],
      [
        "three EUR places on a USD capture are precision's",
        "USD",
        "25.00",
        "EUR",
        "10.000",
        "DECIMAL_PRECISION",
      ],
    ])(
      "boundary: %s, in sandbox's order",
      async (
        _boundary,
        captureCurrency,
        captureValue,
        currency_code,
        value,
        expected,
      ) => {
        const [id, captureId] = await captured(captureValue, captureCurrency);
        const res = await refund(captureId, { currency_code, value });
        expect(res.status).toBe(422);
        expect(details(res).map((detail) => key(detail, "issue"))).toEqual([
          expected,
        ]);
        expect((await store.getOrderById(id))?.status).toBe("COMPLETED");
      },
    );

    it.each([
      "10.000",
      "1.230",
      "10.050",
      "1.000",
      "0.010",
      "0.100",
      "12.3400",
      "200.000",
    ])(
      "boundary: USD %s, places ending in zero, is DECIMAL_PRECISION on a refund, not Orders v2's DECIMALS_NOT_SUPPORTED",
      async (value) => {
        const [id, captureId] = await captured("100.00");
        const res = await refund(captureId, { currency_code: "USD", value });
        expect(res.status).toBe(422);
        expect(details(res)).toStrictEqual([
          {
            field: "/amount/value",
            value,
            location: "body",
            issue: "DECIMAL_PRECISION",
            description: DECIMAL_PRECISION_DESCRIPTION,
          },
        ]);
        expect((await store.getOrderById(id))?.refundedAmount ?? 0).toBe(0);
      },
    );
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
    expect(at(details(res), 0).description).toContain(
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
    const authorization = at(at(units, 0).payments.authorizations, 0);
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

  it("boundary: authorizing and capturing the authorization send no CHECKOUT.ORDER.COMPLETED", async () => {
    const id = await approvedOrder("44.00", "AUTHORIZE");
    expect((await authorize(id)).status).toBe(201);
    expect(await deliveredTypes(id, ["PAYMENT.AUTHORIZATION.CREATED"])).toEqual(
      ["PAYMENT.AUTHORIZATION.CREATED"],
    );

    // The order-level event belongs to the Orders API's capture; an
    // authorization is captured through Payments v2.
    expect((await captureAuthorization(`AUTH-${id.slice(4)}`)).status).toBe(
      201,
    );
    expect(await deliveredTypes(id, [CAPTURE_COMPLETED])).toEqual(
      [CAPTURE_COMPLETED, "PAYMENT.AUTHORIZATION.CREATED"].sort(),
    );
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
    expect(at(units, 0).payments?.authorizations[0]).toMatchObject({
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

  it("captures the authorization, returning a Capture that links up to its authorization (#916)", async () => {
    const id = await approvedOrder("46.00", "AUTHORIZE");
    expect((await authorize(id)).status).toBe(201);
    const authId = `AUTH-${id.slice(4)}`;
    const captureId = `CAP-${id.slice(4)}`;
    const authorizationUp = expect.objectContaining({
      rel: "up",
      href: expect.stringMatching(
        new RegExp(`/v2/payments/authorizations/${authId}$`),
      ),
    });

    const res = await captureAuthorization(authId);
    expect(res.status).toBe(201);
    // A Capture object, not an order.
    expect(body(res).id).toBe(captureId);
    expect(body(res).status).toBe("COMPLETED");
    expect(body(res).final_capture).toBe(true);
    // Sandbox leaves supplementary_data off this response (#691's runs,
    // recorded on #693) and links `up` to the authorization, not the order
    // (measured 2026-10-29, #916).
    expect(body(res)).not.toHaveProperty("supplementary_data");
    expect(body(res).links).toContainEqual(authorizationUp);
    expect((await store.getOrderById(id))?.status).toBe("COMPLETED");

    // The read links the same way and names both ids in related_ids.
    const read = await call("GET", ["v2", "payments", "captures", captureId]);
    expect(read.status).toBe(200);
    expect(body(read).links).toContainEqual(authorizationUp);
    expect(body(read).supplementary_data).toEqual({
      related_ids: { order_id: id, authorization_id: authId },
    });

    // So does the capture inside the order's read.
    const order = await call("GET", ["v2", "checkout", "orders", id]);
    expect(firstCapture(order).links).toContainEqual(authorizationUp);

    // The webhook resource is the read's capture, and its order id is what
    // still files the delivery under the order (extractRelatedOrderId in
    // lib/event-mapping.ts): this lookup matches on that column.
    await vi.waitFor(async () => {
      const delivered = (await webhooks.getEventsForResources([id], 50)).find(
        (event) => event.type === "PAYMENT.CAPTURE.COMPLETED",
      );
      expect(delivered).toBeDefined();
      const resource = (
        JSON.parse(String(delivered?.rawBody)) as {
          resource: Record<string, unknown>;
        }
      ).resource;
      expect(resource.links).toContainEqual(authorizationUp);
      expect(resource.supplementary_data).toEqual({
        related_ids: { order_id: id, authorization_id: authId },
      });
    });
  });

  it("keeps capture and void on a captured or voided authorization's read (#917)", async () => {
    const rels = (res: EmulatorResponse) =>
      (body(res).links as Array<{ rel: string }>).map((link) => link.rel);

    const captured = await approvedOrder("53.00", "AUTHORIZE");
    expect((await authorize(captured)).status).toBe(201);
    const capturedAuth = `AUTH-${captured.slice(4)}`;
    expect((await captureAuthorization(capturedAuth)).status).toBe(201);
    const afterCapture = await call("GET", [
      "v2",
      "payments",
      "authorizations",
      capturedAuth,
    ]);
    expect(body(afterCapture).status).toBe("CAPTURED");
    expect(rels(afterCapture)).toEqual(["self", "capture", "void", "up"]);
    // The link names the call, not a promise: following it is refused.
    expect(issue(await captureAuthorization(capturedAuth))).toBe(
      "AUTHORIZATION_ALREADY_CAPTURED",
    );

    const voided = await approvedOrder("54.00", "AUTHORIZE");
    expect((await authorize(voided)).status).toBe(201);
    const voidedAuth = `AUTH-${voided.slice(4)}`;
    expect((await voidAuthorization(voidedAuth)).status).toBe(204);
    const afterVoid = await call("GET", [
      "v2",
      "payments",
      "authorizations",
      voidedAuth,
    ]);
    expect(body(afterVoid).status).toBe("VOIDED");
    expect(rels(afterVoid)).toEqual(["self", "capture", "void", "up"]);

    // The authorization inside the order's read carries the same links.
    const order = await call("GET", ["v2", "checkout", "orders", voided]);
    const units = body(order).purchase_units as Array<{
      payments: { authorizations: Array<{ links: Array<{ rel: string }> }> };
    }>;
    expect(
      at(at(units, 0).payments.authorizations, 0).links.map((l) => l.rel),
    ).toEqual(["self", "capture", "void", "up"]);

    // Boundary: the PAYMENT.AUTHORIZATION.VOIDED resource keeps PayPal's
    // sample shape, without them.
    await vi.waitFor(async () => {
      const delivered = (
        await webhooks.getEventsForResources([voided], 50)
      ).find((event) => event.type === "PAYMENT.AUTHORIZATION.VOIDED");
      expect(delivered).toBeDefined();
      const resource = (
        JSON.parse(String(delivered?.rawBody)) as {
          resource: { links: Array<{ rel: string }> };
        }
      ).resource;
      expect(resource.links.map((link) => link.rel)).toEqual(["self", "up"]);
    });
  });

  it("refuses to capture the same authorization twice", async () => {
    const id = await approvedOrder("47.00", "AUTHORIZE");
    expect((await authorize(id)).status).toBe(201);
    const authId = `AUTH-${id.slice(4)}`;
    expect((await captureAuthorization(authId)).status).toBe(201);

    const res = await captureAuthorization(authId);
    expect(res.status).toBe(422);
    expect(issue(res)).toBe("AUTHORIZATION_ALREADY_CAPTURED");
    expect(linkShape(res)).toStrictEqual({
      rel: "information_link",
      encType: "application/json",
    });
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
    expect(linkShape(captureAfterVoid)).toStrictEqual({
      rel: "information_link",
      encType: "application/json",
    });

    const voidAgain = await voidAuthorization(authId);
    expect(voidAgain.status).toBe(422);
    expect(issue(voidAgain)).toBe("AUTHORIZATION_VOIDED");
    expect(linkShape(voidAgain)).toStrictEqual({ rel: "information_link" });
  });

  it("refuses to void an authorization that has already been captured", async () => {
    const id = await approvedOrder("50.00", "AUTHORIZE");
    expect((await authorize(id)).status).toBe(201);
    const authId = `AUTH-${id.slice(4)}`;
    expect((await captureAuthorization(authId)).status).toBe(201);

    const res = await voidAuthorization(authId);
    expect(res.status).toBe(422);
    expect(issue(res)).toBe("PREVIOUSLY_CAPTURED");
    expect(linkShape(res)).toStrictEqual({ rel: "information_link" });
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

// ─── Partial and repeated authorization captures (#848) ──────────────────────
//
// What sandbox answered on 2026-10-09, each on a USD 100.00 card
// authorization (#848):
//
//   40.00, final_capture false        → 201, final_capture false, auth
//                                       PARTIALLY_CAPTURED
//   then 75.00, no final_capture      → 201, final_capture true (total
//                                       115.00), auth CAPTURED
//   then 75.01 instead                → 422 MAX_CAPTURE_AMOUNT_EXCEEDED
//   then {} instead                   → 422 MAX_CAPTURE_AMOUNT_EXCEEDED: no
//                                       amount is the full authorized 100.00
//   115.01 alone / 115.00 alone       → 422 / 201
//   EUR 10.00                         → 422 AUTH_CAPTURE_CURRENCY_MISMATCH,
//                                       its link without `encType`
//   "0.00" / "10.005"                 → 422 CANNOT_BE_ZERO_OR_NEGATIVE /
//                                       DECIMAL_PRECISION on /amount/value
//   anything after a final capture    → 422 AUTHORIZATION_ALREADY_CAPTURED
//   void after a 25.00 capture        → 204, auth VOIDED

describe("partial and repeated authorization captures", () => {
  const USD = (value: string) => ({ currency_code: "USD", value });

  /**
   * An authorized order, USD unless a currency is named. Returns
   * [orderId, authorizationId].
   */
  async function authorized(
    value: string,
    currency = "USD",
  ): Promise<[string, string]> {
    const id = await approvedOrder(value, "AUTHORIZE", currency);
    expect((await authorize(id)).status).toBe(201);
    return [id, `AUTH-${id.slice(4)}`];
  }

  async function authorizationStatus(authId: string): Promise<string> {
    const res = await call("GET", ["v2", "payments", "authorizations", authId]);
    expect(res.status).toBe(200);
    return String(body(res).status);
  }

  /** Every PAYMENT.CAPTURE.COMPLETED stored for the order, oldest first. */
  async function completedCaptures(
    orderId: string,
  ): Promise<Array<{ id: string; value: string; final: boolean }>> {
    const events = await webhooks.getEventsForResources([orderId], 50);
    return events
      .filter((event) => event.type === "PAYMENT.CAPTURE.COMPLETED")
      .map((event) => {
        const payload = JSON.parse(event.rawBody) as {
          resource: {
            id: string;
            amount: { value: string };
            final_capture: boolean;
          };
        };
        return {
          id: payload.resource.id,
          value: payload.resource.amount.value,
          final: payload.resource.final_capture,
        };
      })
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  it("happy path: 40.00 then a final 60.00 of 100.00 are two captures, two webhooks, and a CAPTURED authorization", async () => {
    const [id, authId] = await authorized("100.00");
    const suffix = id.slice(4);

    const first = await captureAuthorization(authId, {
      amount: USD("40.00"),
      final_capture: false,
    });
    expect(first.status).toBe(201);
    expect(body(first)).toMatchObject({
      id: `CAP-${suffix}`,
      status: "COMPLETED",
      amount: USD("40.00"),
      final_capture: false,
    });
    expect(await authorizationStatus(authId)).toBe("PARTIALLY_CAPTURED");
    // Still open, so both links an integration follows next are offered.
    const open = await call("GET", [
      "v2",
      "payments",
      "authorizations",
      authId,
    ]);
    const rels = (body(open).links as Array<{ rel: string }>).map(
      (link) => link.rel,
    );
    expect(rels).toEqual(expect.arrayContaining(["capture", "void"]));

    const second = await captureAuthorization(authId, {
      amount: USD("60.00"),
      final_capture: true,
    });
    expect(second.status).toBe(201);
    expect(body(second)).toMatchObject({
      id: `CAP-${suffix}-2`,
      status: "COMPLETED",
      amount: USD("60.00"),
      final_capture: true,
    });
    expect(await authorizationStatus(authId)).toBe("CAPTURED");

    // The order lists both, and they sum to what was captured.
    const order = await call("GET", ["v2", "checkout", "orders", id]);
    const units = body(order).purchase_units as Array<{
      payments: {
        captures: Array<{ id: string; amount: { value: string } }>;
      };
    }>;
    const captures = at(units, 0).payments.captures;
    expect(captures.map((capture) => capture.id)).toEqual([
      `CAP-${suffix}`,
      `CAP-${suffix}-2`,
    ]);
    expect(
      captures.reduce((sum, capture) => sum + Number(capture.amount.value), 0),
    ).toBe(100);
    // Each capture reads back on its own, with its own amount.
    const read = await call("GET", [
      "v2",
      "payments",
      "captures",
      `CAP-${suffix}-2`,
    ]);
    expect(read.status).toBe(200);
    expect(body(read).amount).toEqual(USD("60.00"));

    await vi.waitFor(async () => {
      expect(await completedCaptures(id)).toHaveLength(2);
    });
    expect(await completedCaptures(id)).toEqual([
      { id: `CAP-${suffix}`, value: "40.00", final: false },
      { id: `CAP-${suffix}-2`, value: "60.00", final: true },
    ]);

    const row = await store.getOrderById(id);
    expect(row?.status).toBe("COMPLETED");
    expect(row?.amount).toBe(100);
  });

  it("boundary: neither a partial nor the final capture of an authorization sends CHECKOUT.ORDER.COMPLETED", async () => {
    const [id, authId] = await authorized("100.00");
    expect(
      (
        await captureAuthorization(authId, {
          amount: USD("40.00"),
          final_capture: false,
        })
      ).status,
    ).toBe(201);
    await vi.waitFor(async () => {
      expect(await completedCaptures(id)).toHaveLength(1);
    });
    expect(await deliveredTypes(id, [CAPTURE_COMPLETED])).not.toContain(
      ORDER_COMPLETED,
    );

    expect(
      (
        await captureAuthorization(authId, {
          amount: USD("60.00"),
          final_capture: true,
        })
      ).status,
    ).toBe(201);
    await vi.waitFor(async () => {
      expect(await completedCaptures(id)).toHaveLength(2);
    });
    expect(await deliveredTypes(id, [CAPTURE_COMPLETED])).not.toContain(
      ORDER_COMPLETED,
    );
  });

  it("boundary: no body captures the full authorized amount, final, like PayPal Emulator's own Capture", async () => {
    for (const payload of [{}, { final_capture: true }]) {
      const [id, authId] = await authorized("100.00");
      const res = await captureAuthorization(authId, payload);
      expect(res.status).toBe(201);
      expect(body(res)).toMatchObject({
        id: `CAP-${id.slice(4)}`,
        amount: USD("100.00"),
        final_capture: true,
      });
      expect(await authorizationStatus(authId)).toBe("CAPTURED");
    }
  });

  // Measured on sandbox after review (#848): reaching the authorized
  // amount closes the authorization even when `final_capture: false` was
  // sent, so a later "tip" capture inside the 115% limit is refused.
  it.each([
    ["100.00 alone", ["100.00"]],
    ["40.00 then 60.00", ["40.00", "60.00"]],
  ])(
    "boundary: final_capture false that reaches the authorized amount (%s) is final anyway",
    async (_name, values) => {
      const [, authId] = await authorized("100.00");
      let last: EmulatorResponse | null = null;
      for (const value of values) {
        last = await captureAuthorization(authId, {
          amount: USD(value),
          final_capture: false,
        });
        expect(last.status).toBe(201);
      }
      expect(last && body(last).final_capture).toBe(true);
      expect(await authorizationStatus(authId)).toBe("CAPTURED");
      const tip = await captureAuthorization(authId, {
        amount: USD("10.00"),
        final_capture: false,
      });
      expect(tip.status).toBe(422);
      expect(issue(tip)).toBe("AUTHORIZATION_ALREADY_CAPTURED");
    },
  );

  it("boundary: final_capture omitted leaves the authorization open", async () => {
    const [, authId] = await authorized("100.00");
    const res = await captureAuthorization(authId, { amount: USD("40.00") });
    expect(res.status).toBe(201);
    expect(body(res).final_capture).toBe(false);
    expect(await authorizationStatus(authId)).toBe("PARTIALLY_CAPTURED");
  });

  it("boundary: no amount after a partial capture is the full authorized amount again, over the 115% limit", async () => {
    const [, authId] = await authorized("100.00");
    expect(
      (await captureAuthorization(authId, { amount: USD("40.00") })).status,
    ).toBe(201);
    const res = await captureAuthorization(authId);
    expect(res.status).toBe(422);
    expect(issue(res)).toBe("MAX_CAPTURE_AMOUNT_EXCEEDED");
    expect(await authorizationStatus(authId)).toBe("PARTIALLY_CAPTURED");
  });

  it("boundary: a capture after a final one answers AUTHORIZATION_ALREADY_CAPTURED", async () => {
    const [, authId] = await authorized("100.00");
    expect(
      (
        await captureAuthorization(authId, {
          amount: USD("30.00"),
          final_capture: true,
        })
      ).status,
    ).toBe(201);
    expect(await authorizationStatus(authId)).toBe("CAPTURED");
    for (const payload of [{ amount: USD("10.00") }, {}]) {
      const res = await captureAuthorization(authId, payload);
      expect(res.status).toBe(422);
      expect(issue(res)).toBe("AUTHORIZATION_ALREADY_CAPTURED");
      expect(linkShape(res)).toStrictEqual({
        rel: "information_link",
        encType: "application/json",
      });
    }
  });

  // The 115% overage limit on a 100.00 authorization: 115.00 in total is
  // allowed, 115.01 is not, whether in one capture or after a partial one.
  it.each([
    ["115.00 alone, exactly the 115% limit", [], "115.00", 201],
    ["115.01 alone, one cent over the 115% limit", [], "115.01", 422],
    ["75.00 after 40.00, exactly the 115% limit", ["40.00"], "75.00", 201],
    [
      "75.01 after 40.00, one cent over the 115% limit",
      ["40.00"],
      "75.01",
      422,
    ],
  ])("boundary: %s", async (_name, before, value, status) => {
    const [id, authId] = await authorized("100.00");
    for (const earlier of before) {
      expect(
        (await captureAuthorization(authId, { amount: USD(earlier) })).status,
      ).toBe(201);
    }
    const res = await captureAuthorization(authId, { amount: USD(value) });
    expect(res.status).toBe(status);
    if (status === 201) {
      // Reaching the authorized amount makes it final, sent or not.
      expect(body(res).final_capture).toBe(true);
      expect(await authorizationStatus(authId)).toBe("CAPTURED");
      return;
    }
    expect(details(res)).toEqual([
      {
        issue: "MAX_CAPTURE_AMOUNT_EXCEEDED",
        description:
          "Capture amount exceeds allowable limit. Please contact customer service or your account manager to request the change to your overage limit. The default overage limit is 115%, which allows the sum of all captures to be up to 115% of the order amount.",
      },
    ]);
    expect(linkShape(res)).toStrictEqual({
      rel: "information_link",
      encType: "application/json",
    });
    // Nothing moved: the earlier captures are all the order has.
    expect(
      capturesInOrder(await call("GET", ["v2", "checkout", "orders", id])),
    ).toHaveLength(before.length);
  });

  it("boundary: a currency other than the authorization's is AUTH_CAPTURE_CURRENCY_MISMATCH; case is not compared", async () => {
    const [id, authId] = await authorized("100.00");
    const res = await captureAuthorization(authId, {
      amount: { currency_code: "EUR", value: "10.00" },
    });
    expect(res.status).toBe(422);
    expect(details(res)).toEqual([
      {
        issue: "AUTH_CAPTURE_CURRENCY_MISMATCH",
        description:
          "Currency of capture must be the same as currency of authorization.",
      },
    ]);
    // The one refusal on this route sandbox links without `encType`.
    expect(linkShape(res)).toStrictEqual({ rel: "information_link" });
    expect(await authorizationStatus(authId)).toBe("CREATED");
    expect((await store.getOrderById(id))?.status).toBe("AUTHORIZED");

    const lower = await captureAuthorization(authId, {
      amount: { currency_code: "usd", value: "10.00" },
    });
    expect(lower.status).toBe(201);
    expect(body(lower).amount).toEqual(USD("10.00"));
  });

  it.each([
    ["0.00", "CANNOT_BE_ZERO_OR_NEGATIVE"],
    ["-5.00", "CANNOT_BE_ZERO_OR_NEGATIVE"],
    ["10.005", "DECIMAL_PRECISION"],
  ])(
    "boundary: amount %s is refused %s on /amount/value",
    async (value, name) => {
      const [, authId] = await authorized("100.00");
      const res = await captureAuthorization(authId, { amount: USD(value) });
      expect(res.status).toBe(422);
      expect(details(res)[0]).toMatchObject({
        issue: name,
        field: "/amount/value",
        value,
        location: "body",
      });
      expect(await authorizationStatus(authId)).toBe("CREATED");
    },
  );

  // ── Decimals a currency does not take (#968) ───────────────────────────
  //
  // Measured credentialed against sandbox on 2026-10-09 (#968), on a JPY
  // 1000 card authorization, each sent with `final_capture` false:
  //   JPY "10.5", "10.000", "0.001"   → 422 DECIMALS_NOT_SUPPORTED
  //   USD "10.000"                    → 422 DECIMALS_NOT_SUPPORTED, not the
  //                                     currency mismatch
  // each with one detail: `field` "/amount/value", the `value` as sent,
  // `location` "body", and Orders v2's description, full stop included.
  // The route reads Orders v2's rule in the amount's own currency
  // (`readCaptureRequest` says why). The rest of this block is inferred:
  // the floor winning, the whole-yen 201s, HUF and TWD sharing JPY's rule,
  // the trailing-zero half and its zero-whole-part line on a USD
  // authorization, and two precedence rows a sandbox measurement may flip:
  // USD "10.5" on a JPY authorization answering the mismatch, and JPY
  // "10.5" on a USD authorization answering DECIMALS_NOT_SUPPORTED (the
  // refund measured that shape so, #912).
  const ORDERS_V2_DECIMALS_DESCRIPTION =
    "Currency does not support decimals. Please refer to " +
    "https://developer.paypal.com/docs/integration/direct/rest/currency-codes/ " +
    "for more information.";

  it.each([
    ["JPY", "10.5", "a fraction"],
    ["JPY", "10.000", "three zero places"],
    ["JPY", "0.001", "three places, not DECIMAL_PRECISION"],
    ["JPY", "10.50", "two places, one non-zero"],
    ["jpy", "10.5", "a lower-case code"],
    ["HUF", "10.5", "a fraction"],
    ["TWD", "10.5", "a fraction"],
    ["USD", "10.000", "three places ending in zero"],
    ["USD", "1.230", "three places ending in zero"],
  ])(
    "boundary: %s %s on its own authorization, %s, is refused DECIMALS_NOT_SUPPORTED and captures nothing",
    async (currency_code, value) => {
      const [id, authId] = await authorized(
        currency_code === "USD" ? "100.00" : "1000",
        currency_code.toUpperCase(),
      );
      const res = await captureAuthorization(authId, {
        amount: { currency_code, value },
        final_capture: false,
      });
      expect(res.status).toBe(422);
      expect(details(res)).toStrictEqual([
        {
          field: "/amount/value",
          value,
          location: "body",
          issue: "DECIMALS_NOT_SUPPORTED",
          description: ORDERS_V2_DECIMALS_DESCRIPTION,
        },
      ]);
      expect(linkShape(res)).toStrictEqual({
        rel: "information_link",
        encType: "application/json",
      });
      expect(await authorizationStatus(authId)).toBe("CREATED");
      expect(
        capturesInOrder(await call("GET", ["v2", "checkout", "orders", id])),
      ).toHaveLength(0);
    },
  );

  it.each([["10"], ["10.0"], ["10.00"]])(
    "happy path: JPY %s, a whole amount, captures 10 yen",
    async (value) => {
      const [, authId] = await authorized("1000", "JPY");
      const res = await captureAuthorization(authId, {
        amount: { currency_code: "JPY", value },
        final_capture: false,
      });
      expect(res.status).toBe(201);
      const amount = body(res).amount as Record<string, unknown>;
      expect(amount.currency_code).toBe("JPY");
      expect(Number(amount.value)).toBe(10);
      expect(await authorizationStatus(authId)).toBe("PARTIALLY_CAPTURED");
    },
  );

  it.each([
    [
      "three USD places on a JPY authorization are the currency's, not the mismatch's",
      "JPY",
      "1000",
      { currency_code: "USD", value: "10.000" },
      "DECIMALS_NOT_SUPPORTED",
    ],
    [
      "USD cents on a JPY authorization are the mismatch's",
      "JPY",
      "1000",
      { currency_code: "USD", value: "10.5" },
      "AUTH_CAPTURE_CURRENCY_MISMATCH",
    ],
    [
      "whole USD on a JPY authorization is the mismatch's",
      "JPY",
      "1000",
      { currency_code: "USD", value: "10" },
      "AUTH_CAPTURE_CURRENCY_MISMATCH",
    ],
    [
      "JPY decimals on a USD authorization are the currency's, not the mismatch's",
      "USD",
      "100.00",
      { currency_code: "JPY", value: "10.5" },
      "DECIMALS_NOT_SUPPORTED",
    ],
    [
      "whole yen on a USD authorization is the mismatch's",
      "USD",
      "100.00",
      { currency_code: "JPY", value: "10" },
      "AUTH_CAPTURE_CURRENCY_MISMATCH",
    ],
    [
      "zero yen with three places is the floor's",
      "JPY",
      "1000",
      { currency_code: "JPY", value: "0.000" },
      "CANNOT_BE_ZERO_OR_NEGATIVE",
    ],
    [
      "a negative fraction of a yen is the floor's",
      "JPY",
      "1000",
      { currency_code: "JPY", value: "-0.5" },
      "CANNOT_BE_ZERO_OR_NEGATIVE",
    ],
    [
      "three USD places on a zero whole part stay DECIMAL_PRECISION",
      "USD",
      "100.00",
      { currency_code: "USD", value: "0.010" },
      "DECIMAL_PRECISION",
    ],
  ])(
    "boundary: %s",
    async (_boundary, currency, authorizedValue, amount, expected) => {
      const [, authId] = await authorized(authorizedValue, currency);
      const res = await captureAuthorization(authId, {
        amount,
        final_capture: false,
      });
      expect(res.status).toBe(422);
      expect(details(res).map((detail) => detail.issue)).toEqual([expected]);
      expect(await authorizationStatus(authId)).toBe("CREATED");
    },
  );

  it("happy path: two places on a two-decimal currency still capture, USD 10.50 on a USD authorization", async () => {
    const [, authId] = await authorized("100.00");
    const res = await captureAuthorization(authId, {
      amount: USD("10.50"),
      final_capture: false,
    });
    expect(res.status).toBe(201);
    expect(body(res).amount).toEqual(USD("10.50"));
  });

  it("refunds each capture separately, by its own id", async () => {
    const [id, authId] = await authorized("100.00");
    const suffix = id.slice(4);
    await captureAuthorization(authId, { amount: USD("40.00") });
    await captureAuthorization(authId, {
      amount: USD("60.00"),
      final_capture: true,
    });

    const second = await refund(`CAP-${suffix}-2`);
    expect(second.status).toBe(201);
    expect(body(second)).toMatchObject({
      id: `REF-${suffix}-2-0-6000`,
      amount: USD("60.00"),
    });
    // The refund links back to the capture it reversed, and reads back.
    expect(body(second).links).toContainEqual(
      expect.objectContaining({
        rel: "up",
        href: expect.stringContaining(`/v2/payments/captures/CAP-${suffix}-2`),
      }),
    );
    expect(
      (
        await call("GET", [
          "v2",
          "payments",
          "refunds",
          `REF-${suffix}-2-0-6000`,
        ])
      ).status,
    ).toBe(200);

    // The first capture is untouched: 40.00 refundable, not 100.00.
    const tooMuch = await refund(`CAP-${suffix}`, USD("50.00"));
    expect(tooMuch.status).toBe(422);
    expect(issue(tooMuch)).toBe("REFUND_AMOUNT_EXCEEDED");
    const fullyRefunded = await refund(`CAP-${suffix}-2`, USD("1.00"));
    expect(issue(fullyRefunded)).toBe("CAPTURE_FULLY_REFUNDED");

    const statuses = async () =>
      capturesInOrder(await call("GET", ["v2", "checkout", "orders", id])).map(
        (capture) => capture.status,
      );
    expect(await statuses()).toEqual(["COMPLETED", "REFUNDED"]);
    let row = await store.getOrderById(id);
    expect(row?.status).toBe("PARTIALLY_REFUNDED");
    expect(row?.refundedAmount).toBe(60);

    expect((await refund(`CAP-${suffix}`)).status).toBe(201);
    expect(await statuses()).toEqual(["REFUNDED", "REFUNDED"]);
    row = await store.getOrderById(id);
    expect(row?.status).toBe("REFUNDED");
    expect(row?.refundedAmount).toBe(100);

    // Both refunds' webhooks reach the order's timeline, the second
    // capture's through its `up` link (lib/event-mapping.ts).
    await vi.waitFor(async () => {
      const refunds = (await webhooks.getEventsForResources([id], 50))
        .filter((event) => event.type === "PAYMENT.CAPTURE.REFUNDED")
        .map((event) => event.resourceId)
        .sort();
      expect(refunds).toEqual([
        `REF-${suffix}-0-4000`,
        `REF-${suffix}-2-0-6000`,
      ]);
    });
  });

  it("boundary: a capture id the authorization never minted is a 404", async () => {
    const [id, authId] = await authorized("100.00");
    await captureAuthorization(authId, { amount: USD("40.00") });
    const ghost = `CAP-${id.slice(4)}-3`;
    expect(
      (await call("GET", ["v2", "payments", "captures", ghost])).status,
    ).toBe(404);
    const res = await refund(ghost);
    expect(res.status).toBe(404);
    expect(String(body(res).message)).toBe(`Capture ${ghost} not found`);
  });

  it("voids what a partial capture left, and the capture stands", async () => {
    const [id, authId] = await authorized("100.00");
    await captureAuthorization(authId, { amount: USD("25.00") });

    const res = await voidAuthorization(authId);
    expect(res.status).toBe(204);
    expect(await authorizationStatus(authId)).toBe("VOIDED");
    expect((await store.getOrderById(id))?.status).toBe("COMPLETED");
    expect(
      (await call("GET", ["v2", "payments", "captures", `CAP-${id.slice(4)}`]))
        .status,
    ).toBe(200);

    expect(issue(await captureAuthorization(authId))).toBe(
      "AUTHORIZATION_VOIDED",
    );
    expect(issue(await voidAuthorization(authId))).toBe("AUTHORIZATION_VOIDED");
  });

  it(".79 disputes each capture for its own amount, and the buyer winning refunds only that capture", async () => {
    const [id, authId] = await authorized("100.79");
    const suffix = id.slice(4);
    await captureAuthorization(authId, { amount: USD("40.00") });
    await captureAuthorization(authId, { amount: USD("60.79") });

    // Opened without being awaited; wait until both rows land.
    const opened = await vi.waitFor(async () => {
      const rows = (await disputeStore.getDisputes()).filter(
        (d) => d.orderId === id,
      );
      expect(rows).toHaveLength(2);
      return rows;
    });
    const byCapture = Object.fromEntries(
      opened.map((d) => [d.transactionId, d]),
    );
    expect(byCapture[`CAP-${suffix}`]?.amount).toBe(40);
    expect(byCapture[`CAP-${suffix}-2`]?.amount).toBe(60.79);
    // The CUSTOMER.DISPUTE.CREATED delivery names the same capture.
    await vi.waitFor(async () => {
      const named = (
        await webhooks.getEventsForResources(
          opened.map((d) => d.id),
          50,
        )
      )
        .filter((event) => event.type === "CUSTOMER.DISPUTE.CREATED")
        .map((event) => {
          const payload = JSON.parse(event.rawBody) as {
            resource: {
              disputed_transactions: Array<{ seller_transaction_id: string }>;
            };
          };
          return payload.resource.disputed_transactions[0]
            ?.seller_transaction_id;
        })
        .sort();
      expect(named).toEqual([`CAP-${suffix}`, `CAP-${suffix}-2`]);
    });

    const disputeId = String(byCapture[`CAP-${suffix}`]?.id);
    const accepted = await call("POST", [
      "v1",
      "customer",
      "disputes",
      disputeId,
      "accept-claim",
    ]);
    expect(accepted.status).toBeLessThan(300);
    expect(
      capturesInOrder(await call("GET", ["v2", "checkout", "orders", id])).map(
        (capture) => capture.status,
      ),
    ).toEqual(["REFUNDED", "COMPLETED"]);
    const row = await store.getOrderById(id);
    expect(row?.status).toBe("PARTIALLY_REFUNDED");
    expect(row?.refundedAmount).toBe(40);
  });

  it("tracks a shipment against an authorization's second capture", async () => {
    const [id, authId] = await authorized("100.00");
    const suffix = id.slice(4);
    await captureAuthorization(authId, { amount: USD("40.00") });
    await captureAuthorization(authId, { amount: USD("60.00") });

    const res = await call("POST", ["v2", "checkout", "orders", id, "track"], {
      capture_id: `CAP-${suffix}-2`,
      tracking_number: "1Z999",
      carrier: "UPS",
    });
    expect(res.status).toBe(201);
  });
});

/** `purchase_units[0].payments.captures` of an order read, or none. */
function capturesInOrder(
  res: EmulatorResponse,
): Array<Record<string, unknown>> {
  const units = body(res).purchase_units as Array<{
    payments?: { captures?: Array<Record<string, unknown>> };
  }>;
  return at(units, 0).payments?.captures ?? [];
}

// ─── GET order status mapping ────────────────────────────────────────────────

describe("GET /v2/checkout/orders/{id}", () => {
  it("404s an unknown order", async () => {
    const res = await call("GET", ["v2", "checkout", "orders", "ORD-GHOST1"]);
    expect(res.status).toBe(404);
  });

  it("maps PayPal Emulator's row status onto PayPal's order status", async () => {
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

// ─── amount.breakdown and items[] ────────────────────────────────────────────
//
// The most common 422s a real Orders v2 integration hits, and the ones the
// emulator used to accept silently. Issue names and wording:
// https://developer.paypal.com/api/orders/v2/error-messages

/** Every issue a 422 carries, in order. */
function issues(res: EmulatorResponse): string[] {
  return details(res).map((d) => key(d, "issue"));
}

/** A one-unit create body with whatever amount/items the case needs. */
function orderWith(unit: Record<string, unknown>): Record<string, unknown> {
  return { intent: "CAPTURE", purchase_units: [unit] };
}

function usd(value: string): Record<string, string> {
  return { currency_code: "USD", value };
}

describe("POST /v2/checkout/orders — amount breakdown and items", () => {
  function create(payload: Record<string, unknown>): Promise<EmulatorResponse> {
    return call("POST", ["v2", "checkout", "orders"], payload);
  }

  it("accepts PayPal's own worked example, and echoes it back", async () => {
    // Straight from the `orders_patch_add_items_and_replace_amount` sample in
    // PayPal's OpenAPI specification: 90.00×1 + 45.00×2 = 180.00 item_total,
    // 10.00×1 + 5.00×2 = 20.00 tax_total, +5.00 shipping = 205.00.
    const res = await create(
      orderWith({
        amount: {
          ...usd("205.00"),
          breakdown: {
            item_total: usd("180.00"),
            tax_total: usd("20.00"),
            shipping: usd("5.00"),
            handling: usd("0.00"),
            shipping_discount: usd("0.00"),
          },
        },
        items: [
          {
            name: "T-Shirt",
            unit_amount: usd("90.00"),
            tax: usd("10.00"),
            quantity: "1",
            category: "PHYSICAL_GOODS",
          },
          {
            name: "Shoes",
            unit_amount: usd("45.00"),
            tax: usd("5.00"),
            quantity: "2",
            category: "PHYSICAL_GOODS",
          },
        ],
      }),
    );
    expect(res.status).toBe(201);

    const unit = at(
      body(res).purchase_units as Array<Record<string, unknown>>,
      0,
    );
    expect(unit.amount).toEqual({
      currency_code: "USD",
      value: "205.00",
      breakdown: {
        item_total: usd("180.00"),
        tax_total: usd("20.00"),
        shipping: usd("5.00"),
        handling: usd("0.00"),
        shipping_discount: usd("0.00"),
      },
    });
    expect((unit.items as unknown[]).length).toBe(2);

    // And a re-read reports the same unit, so an integration can recover it.
    const read = await call("GET", [
      "v2",
      "checkout",
      "orders",
      String(body(res).id),
    ]);
    const reread = at(
      body(read).purchase_units as Array<Record<string, unknown>>,
      0,
    );
    expect(reread.amount).toEqual(unit.amount);
  });

  it("refuses a breakdown that does not add up to the total", async () => {
    const res = await create(
      orderWith({
        amount: {
          ...usd("100.00"),
          breakdown: { item_total: usd("80.00"), shipping: usd("5.00") },
        },
      }),
    );
    expect(res.status).toBe(422);
    expect(body(res).name).toBe("UNPROCESSABLE_ENTITY");
    expect(issues(res)).toEqual(["AMOUNT_MISMATCH"]);
    expect(details(res)[0]).toMatchObject({
      field: "/purchase_units/@reference_id=='default'/amount/value",
      location: "body",
      description:
        "Should equal item_total + tax_total + shipping + handling + " +
        "insurance - shipping_discount - discount.",
    });
    // One information_link per issue, like PayPal's own body.
    expect(
      (body(res).links as Array<{ rel: string }>).map((l) => l.rel),
    ).toEqual(["information_link"]);
  });

  it("subtracts the discounts rather than adding them", async () => {
    // 80.00 items + 10.00 shipping − 5.00 shipping_discount − 5.00 discount.
    const res = await create(
      orderWith({
        amount: {
          ...usd("80.00"),
          breakdown: {
            item_total: usd("80.00"),
            shipping: usd("10.00"),
            shipping_discount: usd("5.00"),
            discount: usd("5.00"),
          },
        },
      }),
    );
    expect(res.status).toBe(201);
  });

  it("reports an item-total and a tax-total mismatch together", async () => {
    const res = await create(
      orderWith({
        amount: {
          ...usd("33.00"),
          breakdown: { item_total: usd("30.00"), tax_total: usd("3.00") },
        },
        // 2 × 10.00 = 20.00, not 30.00; 2 × 2.00 = 4.00, not 3.00.
        items: [
          {
            name: "Mug",
            unit_amount: usd("10.00"),
            tax: usd("2.00"),
            quantity: "2",
          },
        ],
      }),
    );
    expect(res.status).toBe(422);
    expect(issues(res)).toEqual(["ITEM_TOTAL_MISMATCH", "TAX_TOTAL_MISMATCH"]);
    expect(at(details(res), 0).field).toBe(
      "/purchase_units/@reference_id=='default'/amount/breakdown/item_total",
    );
  });

  it("requires the breakdown totals the items imply", async () => {
    const priced = await create(
      orderWith({
        amount: usd("10.00"),
        items: [{ name: "Mug", unit_amount: usd("10.00"), quantity: "1" }],
      }),
    );
    expect(priced.status).toBe(422);
    expect(issues(priced)).toEqual(["ITEM_TOTAL_REQUIRED"]);

    const taxed = await create(
      orderWith({
        amount: {
          ...usd("10.00"),
          breakdown: { item_total: usd("10.00") },
        },
        items: [
          {
            name: "Mug",
            unit_amount: usd("10.00"),
            tax: usd("1.00"),
            quantity: "1",
          },
        ],
      }),
    );
    expect(taxed.status).toBe(422);
    expect(issues(taxed)).toContain("TAX_TOTAL_REQUIRED");
  });

  it("refuses a second currency anywhere in the unit", async () => {
    const inBreakdown = await create(
      orderWith({
        amount: {
          ...usd("10.00"),
          breakdown: { item_total: { currency_code: "EUR", value: "10.00" } },
        },
      }),
    );
    expect(inBreakdown.status).toBe(422);
    expect(issues(inBreakdown)).toContain("MULTI_CURRENCY_ORDER");
  });

  it("refuses money the currency cannot express, and money below zero", async () => {
    const precision = await create(
      orderWith({
        amount: {
          ...usd("10.00"),
          breakdown: { item_total: usd("9.999"), shipping: usd("0.001") },
        },
      }),
    );
    expect(precision.status).toBe(422);
    expect(issues(precision)).toContain("DECIMAL_PRECISION");

    const negative = await create(
      orderWith({
        amount: {
          ...usd("10.00"),
          breakdown: { item_total: usd("15.00"), discount: usd("-5.00") },
        },
      }),
    );
    expect(negative.status).toBe(422);
    expect(issues(negative)).toContain("CANNOT_BE_NEGATIVE");

    const nothing = await create(orderWith({ amount: usd("0.00") }));
    expect(nothing.status).toBe(422);
    expect(issues(nothing)).toEqual(["CANNOT_BE_ZERO_OR_NEGATIVE"]);

    // Below zero AND past two places names the sign alone, as sandbox did
    // for this discount (credentialed, 2026-10-02, #748).
    const both = await create(
      orderWith({
        amount: {
          ...usd("10.00"),
          breakdown: { item_total: usd("15.00"), discount: usd("-5.001") },
        },
      }),
    );
    expect(both.status).toBe(422);
    expect(issues(both)).not.toContain("DECIMAL_PRECISION");
    expect(issues(both)).toContain("CANNOT_BE_NEGATIVE");
  });

  it("refuses an item with no name, and a quantity that is not a count", async () => {
    const res = await create(
      orderWith({
        amount: { ...usd("10.00"), breakdown: { item_total: usd("10.00") } },
        items: [{ unit_amount: usd("10.00"), quantity: "0" }],
      }),
    );
    expect(res.status).toBe(400);
    expect(body(res).name).toBe("INVALID_REQUEST");
    expect(details(res)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: "/purchase_units/@reference_id=='default'/items/0/name",
          issue: "MISSING_REQUIRED_PARAMETER",
        }),
        expect.objectContaining({
          field: "/purchase_units/@reference_id=='default'/items/0/quantity",
          issue: "INVALID_PARAMETER_SYNTAX",
        }),
      ]),
    );
  });

  // The pre-dispatch OpenAPI gate (#41) owns the enum, and reports
  // INVALID_PARAMETER_VALUE — PayPal's own issue for an enum violation.
  it("refuses an item category outside PayPal's three", async () => {
    const res = await create(
      orderWith({
        amount: { ...usd("10.00"), breakdown: { item_total: usd("10.00") } },
        items: [
          {
            name: "Mug",
            unit_amount: usd("10.00"),
            quantity: "1",
            category: "MERCH",
          },
        ],
      }),
    );
    expect(res.status).toBe(400);
    expect(details(res)[0]).toMatchObject({
      field: "/purchase_units/@reference_id=='default'/items/0/category",
      issue: "INVALID_PARAMETER_VALUE",
    });
  });
});

// PayPal's ceiling, "Should be less than or equal to 999999999999999.99"
// (https://developer.paypal.com/api/rest/reference/orders/v2/errors/). The
// boundary rows are sandbox's answers to the same creates, credentialed on
// 2026-10-28 (#853). Sandbox answers the ceiling itself, and any USD total
// above 2000000.00, with TRANSACTION_LIMIT_EXCEEDED for the contract app's
// account, a separate limit the emulator does not model (#1155).
describe("POST /v2/checkout/orders — PayPal's ceiling", () => {
  const TOTAL = "/purchase_units/@reference_id=='default'/amount/value";

  function create(payload: Record<string, unknown>): Promise<EmulatorResponse> {
    return call("POST", ["v2", "checkout", "orders"], payload);
  }

  for (const value of ["999999999999999.99", "0.01", "999999999999999.9"]) {
    it(`passes the ceiling check for amount.value ${value}`, async () => {
      const res = await create(orderWith({ amount: usd(value) }));
      expect(res.status).toBe(201);
    });
  }

  const OVER: Array<[string, Record<string, unknown>, string[][]]> = [
    [
      "amount.value 1000000000000000.00",
      { amount: usd("1000000000000000.00") },
      [[TOTAL, "MAX_VALUE_EXCEEDED"]],
    ],
    [
      "amount.value 1000000000000000",
      { amount: usd("1000000000000000") },
      [[TOTAL, "MAX_VALUE_EXCEEDED"]],
    ],
    [
      "amount.value 1000000000000000.01",
      { amount: usd("1000000000000000.01") },
      [[TOTAL, "MAX_VALUE_EXCEEDED"]],
    ],
    [
      "amount.value 1000000000000000.1",
      { amount: usd("1000000000000000.1") },
      [[TOTAL, "MAX_VALUE_EXCEEDED"]],
    ],
    [
      "JPY amount.value 1000000000000000",
      { amount: { currency_code: "JPY", value: "1000000000000000" } },
      [[TOTAL, "MAX_VALUE_EXCEEDED"]],
    ],
    [
      "amount.value -1000000000000000.00, the floor alone",
      { amount: usd("-1000000000000000.00") },
      [[TOTAL, "CANNOT_BE_ZERO_OR_NEGATIVE"]],
    ],
    [
      "amount.value 1000000000000000.001, the precision alone",
      { amount: usd("1000000000000000.001") },
      [[TOTAL, "DECIMAL_PRECISION"]],
    ],
  ];
  for (const [name, unit, expected] of OVER) {
    it(`answers ${name} with 422, as sandbox does`, async () => {
      const res = await create(orderWith(unit));
      expect(res.status).toBe(422);
      expect(body(res).name).toBe("UNPROCESSABLE_ENTITY");
      expect(details(res).map((d) => [d.field, d.issue])).toEqual(expected);
    });
  }

  // Sandbox answers this one MAX_VALUE_EXCEEDED alone; the emulator also
  // names the AMOUNT_MISMATCH it causes, which #913 tracks.
  it("answers breakdown item_total 1000000000000000.00 with MAX_VALUE_EXCEEDED at that field", async () => {
    const res = await create(
      orderWith({
        amount: {
          ...usd("10.00"),
          breakdown: { item_total: usd("1000000000000000.00") },
        },
      }),
    );
    expect(res.status).toBe(422);
    expect(details(res)).toContainEqual({
      field:
        "/purchase_units/@reference_id=='default'/amount/breakdown/item_total/value",
      location: "body",
      issue: "MAX_VALUE_EXCEEDED",
      description: "Should be less than or equal to 999999999999999.99.",
    });
  });
});

// Sandbox takes 1 to 10 purchase units, credentialed on 2026-10-28 (#861):
// two and ten units with distinct reference_ids answered 201 CREATED, and
// eleven 400 INVALID_ARRAY_MAX_ITEMS at /purchase_units. A PayPal Emulator
// order holds one, so a second is refused rather than dropped.
describe("POST /v2/checkout/orders — one purchase unit", () => {
  const PLAIN_CARD = {
    number: "4012888888881881",
    expiry: "2030-01",
    name: "Ada Lovelace",
  };

  function create(payload: Record<string, unknown>): Promise<EmulatorResponse> {
    return call("POST", ["v2", "checkout", "orders"], payload);
  }

  function unitsOf(
    count: number,
    value = "1.00",
  ): Array<Record<string, unknown>> {
    return Array.from({ length: count }, (_, index) => ({
      reference_id: `unit-${index}`,
      amount: usd(value),
    }));
  }

  it("creates an order with one purchase unit", async () => {
    const res = await create({ intent: "CAPTURE", purchase_units: unitsOf(1) });
    expect(res.status).toBe(201);
  });

  for (const count of [2, 10]) {
    it(`refuses ${count} purchase units with PAYPAL_EMULATOR_SINGLE_PURCHASE_UNIT at /purchase_units/1`, async () => {
      const res = await create({
        intent: "CAPTURE",
        purchase_units: unitsOf(count),
      });
      expect(res.status).toBe(422);
      expect(body(res).name).toBe("UNPROCESSABLE_ENTITY");
      expect(details(res)).toEqual([
        {
          field: "/purchase_units/1",
          location: "body",
          issue: "PAYPAL_EMULATOR_SINGLE_PURCHASE_UNIT",
          description:
            "PayPal Emulator models one purchase unit per order, and this " +
            `order sends ${count}. PayPal sandbox accepts up to 10. Send one ` +
            "purchase unit, or run this order against the sandbox. The " +
            "compatibility evidence at /docs/compatibility lists this under " +
            "POST /v2/checkout/orders.",
        },
      ]);
    });
  }

  it("refuses 11 purchase units with the spec gate's INVALID_ARRAY_MAX_ITEMS, as sandbox does", async () => {
    const res = await create({
      intent: "CAPTURE",
      purchase_units: unitsOf(11),
    });
    expect(res.status).toBe(400);
    expect(details(res).map((d) => [d.field, d.issue])).toEqual([
      ["/purchase_units", "INVALID_ARRAY_MAX_ITEMS"],
    ]);
  });

  it("refuses 0 purchase units with the existing at-least-one refusal", async () => {
    const res = await create({ intent: "CAPTURE", purchase_units: [] });
    expect(res.status).toBe(400);
    expect(details(res).map((d) => [d.field, d.issue])).toEqual([
      ["/purchase_units", "INVALID_ARRAY_MIN_ITEMS"],
    ]);
  });

  // A card is charged inside the create call, so a dropped unit would have
  // stored a COMPLETED row and fired PAYMENT.CAPTURE.COMPLETED here.
  // Webhooks are fire-and-forget: a one-unit control create is charged
  // after the refusal, and once ITS webhook lands no stored event carries
  // the refused order's amount.
  it("writes no payment row and fires no webhook for 2 purchase units", async () => {
    const before = await store.countPayments();
    const refused = await create({
      intent: "CAPTURE",
      purchase_units: unitsOf(2, "86.13"),
      payment_source: { card: PLAIN_CARD },
    });
    expect(refused.status).toBe(422);
    expect(await store.countPayments()).toBe(before);

    const control = await create({
      intent: "CAPTURE",
      purchase_units: unitsOf(1, "86.14"),
      payment_source: { card: PLAIN_CARD },
    });
    expect(control.status).toBe(201);
    const controlId = String(body(control).id);
    await vi.waitFor(async () => {
      expect(await webhooks.getEventsForResources([controlId], 10)).not.toEqual(
        [],
      );
    });
    const events = await webhooks.getEvents(500);
    const bodies = await webhooks.getEventBodies(events.map((e) => e.id));
    expect(Object.values(bodies).some((raw) => raw.includes("86.14"))).toBe(
      true,
    );
    expect(Object.values(bodies).some((raw) => raw.includes("86.13"))).toBe(
      false,
    );
  });
});

// Every row is sandbox's answer to the same create, credentialed on
// 2026-10-02 and 2026-10-09 (#811). HUF, JPY and TWD take no decimals
// (https://developer.paypal.com/api/rest/reference/currency-codes/), and
// every other currency is refused DECIMALS_NOT_SUPPORTED rather than
// DECIMAL_PRECISION for exactly three places ending in zero on a non-zero
// whole part. Sandbox answered each row with one detail on the total.
describe("POST /v2/checkout/orders — decimals a currency does not take", () => {
  function create(payload: Record<string, unknown>): Promise<EmulatorResponse> {
    return call("POST", ["v2", "checkout", "orders"], payload);
  }

  function money(currency: string, value: string): Record<string, string> {
    return { currency_code: currency, value };
  }

  const TOTAL = "/purchase_units/@reference_id=='default'/amount/value";

  const REFUSED: Array<[string, string, string, string]> = [
    ["JPY", "12.3", "DECIMALS_NOT_SUPPORTED", "a fraction"],
    ["JPY", "0.5", "DECIMALS_NOT_SUPPORTED", "a fraction under one"],
    [
      "JPY",
      "12.345",
      "DECIMALS_NOT_SUPPORTED",
      "three places, not DECIMAL_PRECISION",
    ],
    ["JPY", "12.000", "DECIMALS_NOT_SUPPORTED", "three zero places"],
    ["JPY", "1000.000", "DECIMALS_NOT_SUPPORTED", "three zero places"],
    ["JPY", "0.000001", "DECIMALS_NOT_SUPPORTED", "six places"],
    ["JPY", "0.50", "DECIMALS_NOT_SUPPORTED", "two places, one non-zero"],
    ["JPY", "12.0000", "DECIMALS_NOT_SUPPORTED", "four zero places"],
    ["JPY", "12.3000", "DECIMALS_NOT_SUPPORTED", "four places"],
    ["jpy", "12.3", "DECIMALS_NOT_SUPPORTED", "a lower-case code"],
    ["HUF", "10.5", "DECIMALS_NOT_SUPPORTED", "a fraction"],
    ["HUF", "12.000", "DECIMALS_NOT_SUPPORTED", "three zero places"],
    ["TWD", "10.5", "DECIMALS_NOT_SUPPORTED", "a fraction"],
    ["JPY", "-5.5", "CANNOT_BE_ZERO_OR_NEGATIVE", "below zero wins"],
    ["JPY", "0.0", "CANNOT_BE_ZERO_OR_NEGATIVE", "zero wins"],
    ["JPY", "0.000", "CANNOT_BE_ZERO_OR_NEGATIVE", "zero wins"],
    ["USD", "12.340", "DECIMALS_NOT_SUPPORTED", "three places ending in zero"],
    ["USD", "12.300", "DECIMALS_NOT_SUPPORTED", "three places ending in zero"],
    ["USD", "29.000", "DECIMALS_NOT_SUPPORTED", "three zero places"],
    ["USD", "1.000", "DECIMALS_NOT_SUPPORTED", "a whole part of one"],
    ["USD", "9.990", "DECIMALS_NOT_SUPPORTED", "three places ending in zero"],
    ["USD", "10.050", "DECIMALS_NOT_SUPPORTED", "three places ending in zero"],
    ["USD", "1.230", "DECIMALS_NOT_SUPPORTED", "three places ending in zero"],
    ["USD", "1.200", "DECIMALS_NOT_SUPPORTED", "three places ending in zero"],
    ["USD", "10.000", "DECIMALS_NOT_SUPPORTED", "three zero places"],
    ["USD", "100.000", "DECIMALS_NOT_SUPPORTED", "three zero places"],
    ["USD", "1.010", "DECIMALS_NOT_SUPPORTED", "three places ending in zero"],
    ["USD", "123.450", "DECIMALS_NOT_SUPPORTED", "three places ending in zero"],
    ["USD", "0.100", "DECIMAL_PRECISION", "a zero whole part"],
    ["USD", "0.120", "DECIMAL_PRECISION", "a zero whole part"],
    ["USD", "0.500", "DECIMAL_PRECISION", "a zero whole part"],
    ["USD", "12.3450", "DECIMAL_PRECISION", "four places ending in zero"],
    [
      "USD",
      "01.230",
      "DECIMALS_NOT_SUPPORTED",
      "a leading zero on a whole part of one",
    ],
    ["EUR", "12.340", "DECIMALS_NOT_SUPPORTED", "another two-decimal currency"],
    ["USD", "0.010", "DECIMAL_PRECISION", "a zero whole part"],
    ["USD", "0.990", "DECIMAL_PRECISION", "a zero whole part"],
    ["USD", ".120", "DECIMAL_PRECISION", "no whole part"],
    ["USD", "00.120", "DECIMAL_PRECISION", "a whole part of zeros"],
    ["USD", "12.345", "DECIMAL_PRECISION", "three places ending in five"],
    ["USD", "12.3400", "DECIMAL_PRECISION", "four places ending in zero"],
    ["USD", "12.0000", "DECIMAL_PRECISION", "four zero places"],
    ["USD", "12.340000", "DECIMAL_PRECISION", "six places"],
  ];

  it.each(REFUSED)(
    "boundary: %s %s answers 422 %s alone (%s), as sandbox does",
    async (currency, value, expected) => {
      const res = await create(orderWith({ amount: money(currency, value) }));
      expect(res.status).toBe(422);
      expect(body(res).name).toBe("UNPROCESSABLE_ENTITY");
      expect(details(res).map((d) => [d.field, d.issue])).toEqual([
        [TOTAL, expected],
      ]);
    },
  );

  it("names the currency codes page in the refusal, in sandbox's words", async () => {
    const res = await create(orderWith({ amount: money("JPY", "12.3") }));
    expect(details(res)).toEqual([
      {
        field: TOTAL,
        location: "body",
        issue: "DECIMALS_NOT_SUPPORTED",
        description:
          "Currency does not support decimals. Please refer to " +
          "https://developer.paypal.com/docs/integration/direct/rest/currency-codes/ " +
          "for more information.",
      },
    ]);
  });

  it.each([
    ["JPY", "12"],
    ["JPY", "12.0"],
    ["JPY", "12.00"],
    ["HUF", "10"],
    ["TWD", "10"],
    ["USD", "12.34"],
  ])(
    "happy path: %s %s creates the order, as sandbox does",
    async (currency, value) => {
      const res = await create(orderWith({ amount: money(currency, value) }));
      expect(res.status).toBe(201);
    },
  );

  // A value whose decimals are all zero adds up like a whole number, so each
  // case below refuses the one field it names and nothing else.
  const PART_CASES: Array<[string, Record<string, unknown>, string]> = [
    [
      "breakdown item_total",
      {
        amount: {
          ...money("JPY", "12"),
          breakdown: { item_total: money("JPY", "12.000") },
        },
      },
      "/amount/breakdown/item_total/value",
    ],
    ...(["shipping", "handling", "tax_total", "insurance"] as const).map(
      (name): [string, Record<string, unknown>, string] => [
        `breakdown ${name}`,
        {
          amount: {
            ...money("JPY", "112"),
            breakdown: {
              item_total: money("JPY", "100"),
              [name]: money("JPY", "12.000"),
            },
          },
        },
        `/amount/breakdown/${name}/value`,
      ],
    ),
    ...(["shipping_discount", "discount"] as const).map(
      (name): [string, Record<string, unknown>, string] => [
        `breakdown ${name}`,
        {
          amount: {
            ...money("JPY", "88"),
            breakdown: {
              item_total: money("JPY", "100"),
              [name]: money("JPY", "12.000"),
            },
          },
        },
        `/amount/breakdown/${name}/value`,
      ],
    ),
    [
      "item unit_amount",
      {
        amount: {
          ...money("JPY", "12"),
          breakdown: { item_total: money("JPY", "12") },
        },
        items: [
          { name: "Mug", quantity: "1", unit_amount: money("JPY", "12.000") },
        ],
      },
      "/items/0/unit_amount/value",
    ],
    [
      "item tax",
      {
        amount: {
          ...money("JPY", "13"),
          breakdown: {
            item_total: money("JPY", "12"),
            tax_total: money("JPY", "1"),
          },
        },
        items: [
          {
            name: "Mug",
            quantity: "1",
            unit_amount: money("JPY", "12"),
            tax: money("JPY", "1.000"),
          },
        ],
      },
      "/items/0/tax/value",
    ],
    // The issue's own breakdown row and its item twin, both measured: USD
    // three places ending in zero is refused on a part as on the total.
    [
      "USD breakdown item_total",
      { amount: { ...usd("12.34"), breakdown: { item_total: usd("12.340") } } },
      "/amount/breakdown/item_total/value",
    ],
    [
      "USD item unit_amount",
      {
        amount: { ...usd("12.34"), breakdown: { item_total: usd("12.34") } },
        items: [{ name: "Mug", quantity: "1", unit_amount: usd("12.340") }],
      },
      "/items/0/unit_amount/value",
    ],
  ];

  it.each(PART_CASES)(
    "boundary: a %s the currency cannot hold answers 422 DECIMALS_NOT_SUPPORTED on that field",
    async (_label, unit, field) => {
      const res = await create(orderWith(unit));
      expect(res.status).toBe(422);
      expect(details(res).map((d) => [d.field, d.issue])).toEqual([
        [
          `/purchase_units/@reference_id=='default'${field}`,
          "DECIMALS_NOT_SUPPORTED",
        ],
      ]);
    },
  );

  // A zero part passes the floor (`zeroAllowed`), and with a zero whole part
  // the trailing-zero rule does not apply, so it falls through to
  // DECIMAL_PRECISION, as sandbox answered USD shipping "0.000" (#811).
  it("boundary: a USD shipping of 0.000 answers DECIMAL_PRECISION, not DECIMALS_NOT_SUPPORTED", async () => {
    const res = await create(
      orderWith({
        amount: {
          ...usd("12.34"),
          breakdown: { item_total: usd("12.34"), shipping: usd("0.000") },
        },
      }),
    );
    expect(res.status).toBe(422);
    expect(details(res).map((d) => [d.field, d.issue])).toEqual([
      [
        "/purchase_units/@reference_id=='default'/amount/breakdown/shipping/value",
        "DECIMAL_PRECISION",
      ],
    ]);
  });

  it("happy path: a JPY breakdown and items in whole yen create the order", async () => {
    const res = await create(
      orderWith({
        amount: {
          ...money("JPY", "1300"),
          breakdown: {
            item_total: money("JPY", "1200.0"),
            tax_total: money("JPY", "100.00"),
          },
        },
        items: [
          {
            name: "Mug",
            quantity: "2",
            unit_amount: money("JPY", "600"),
            tax: money("JPY", "50"),
          },
        ],
      }),
    );
    expect(res.status).toBe(201);
  });
});

// ─── PATCH /v2/checkout/orders/{id} ──────────────────────────────────────────
//
// A JSON Patch document against an unpaid order. The rules under test are
// PayPal's: which paths accept which operations, which refusal each violation
// earns, and the atomicity that means a rejected document changes nothing.
// https://developer.paypal.com/docs/api/orders/v2/#orders_patch

/** The unit's own address in every patch path and error field. */
const AT = "/purchase_units/@reference_id=='default'";

/**
 * A patch request. `operations` is `unknown` because half the cases here
 * send a body the type would refuse on purpose (a member that is not an
 * object, a `path` that is not a string), and the router's parameter is the
 * parsed JSON body, so the narrowing belongs at this one boundary rather
 * than at every call site. Same shape as the three patch helpers in
 * tests/unit/emulator-subscriptions-plans.test.ts.
 */
function patch(id: string, operations: unknown): Promise<EmulatorResponse> {
  return handlers.handleEmulatorRequest(
    "PATCH",
    ["v2", "checkout", "orders", id],
    operations as Record<string, unknown>,
    new URLSearchParams(),
    { headers: new Headers({ authorization: `Bearer ${token}` }) },
  );
}

/** `purchase_units[0]` of a read. */
async function readUnit(id: string): Promise<Record<string, unknown>> {
  const res = await call("GET", ["v2", "checkout", "orders", id]);
  return at(body(res).purchase_units as Array<Record<string, unknown>>, 0);
}

describe("PATCH /v2/checkout/orders/{id}", () => {
  it("replaces the amount, and the new figure is what captures", async () => {
    const id = await createOrder("25.00");
    const res = await patch(id, [
      { op: "replace", path: `${AT}/amount`, value: usd("30.00") },
    ]);
    // 204 No Content — PayPal returns no body for a successful patch.
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();

    // The persisted row moved, so the dashboard and the webhook agree too.
    expect((await store.getOrderById(id))?.amount).toBe(30);
    expect((await readUnit(id)).amount).toEqual(usd("30.00"));

    expect((await approve(id)).status).toBe(200);
    const captured = await capture(id);
    expect(captured.status).toBe(201);
    expect(firstCapture(captured).amount).toEqual(usd("30.00"));
  });

  it("takes a lower-case code on a replaced amount and reads it back upper-cased", async () => {
    // Sandbox: 204, then a GET reading `"USD"` (#741, credentialed).
    const id = await createOrder("25.00");
    const res = await patch(id, [
      {
        op: "replace",
        path: `${AT}/amount`,
        value: { currency_code: "usd", value: "31.00" },
      },
    ]);
    expect(res.status).toBe(204);
    expect((await readUnit(id)).amount).toEqual(usd("31.00"));
    expect((await store.getOrderById(id))?.currency).toBe("USD");
  });

  it("patches an APPROVED order too — PayPal allows CREATED or APPROVED", async () => {
    const id = await approvedOrder("25.00");
    expect(
      (
        await patch(id, [
          { op: "replace", path: `${AT}/amount`, value: usd("26.00") },
        ])
      ).status,
    ).toBe(204);
    expect((await store.getOrderById(id))?.amount).toBe(26);
  });

  it("refuses to patch an order once the money has moved", async () => {
    const id = await approvedOrder("27.00");
    expect((await capture(id)).status).toBe(201);

    const res = await patch(id, [
      { op: "replace", path: `${AT}/amount`, value: usd("28.00") },
    ]);
    expect(res.status).toBe(422);
    expect(issue(res)).toBe("ORDER_ALREADY_COMPLETED");
    // And nothing moved.
    expect((await store.getOrderById(id))?.amount).toBe(27);
  });

  it("404s an unknown order", async () => {
    const res = await patch("ORD-GHOST1", [
      { op: "replace", path: `${AT}/amount`, value: usd("1.00") },
    ]);
    expect(res.status).toBe(404);
    expect(body(res).name).toBe("RESOURCE_NOT_FOUND");
  });

  it("sets, then removes, the descriptive fields", async () => {
    const id = await createOrder("25.00");
    expect(
      (
        await patch(id, [
          { op: "add", path: `${AT}/description`, value: "Seat upgrade" },
          { op: "add", path: `${AT}/custom_id`, value: "cart-7781" },
          { op: "add", path: `${AT}/invoice_id`, value: "INV-2026-0001" },
        ])
      ).status,
    ).toBe(204);

    expect(await readUnit(id)).toMatchObject({
      description: "Seat upgrade",
      custom_id: "cart-7781",
      invoice_id: "INV-2026-0001",
    });

    expect(
      (await patch(id, [{ op: "remove", path: `${AT}/custom_id` }])).status,
    ).toBe(204);
    expect(await readUnit(id)).not.toHaveProperty("custom_id");
  });

  it("truncates a soft descriptor to the 22 characters PayPal reflects", async () => {
    const id = await createOrder("25.00");
    expect(
      (
        await patch(id, [
          {
            op: "replace",
            path: `${AT}/soft_descriptor`,
            value: "SAMPLE SEAT UPGRADE ORDER 7781",
          },
        ])
      ).status,
    ).toBe(204);
    expect((await readUnit(id)).soft_descriptor).toBe("SAMPLE SEAT UPGRADE OR");
  });

  it("adds then replaces the shipping address, and will not remove it", async () => {
    const id = await createOrder("25.00");
    const address = {
      address_line_1: "2211 N First Street",
      admin_area_2: "San Jose",
      admin_area_1: "CA",
      postal_code: "95131",
      country_code: "US",
    };
    expect(
      (
        await patch(id, [
          { op: "add", path: `${AT}/shipping/address`, value: address },
        ])
      ).status,
    ).toBe(204);
    expect((await readUnit(id)).shipping).toEqual({ address });

    const moved = { ...address, admin_area_2: "Santa Clara" };
    expect(
      (
        await patch(id, [
          { op: "replace", path: `${AT}/shipping/address`, value: moved },
        ])
      ).status,
    ).toBe(204);
    expect((await readUnit(id)).shipping).toEqual({ address: moved });

    // PayPal's patchable table gives shipping.address `replace, add` and no
    // `remove`: once an order has a shipping address it keeps one.
    const removed = await patch(id, [
      { op: "remove", path: `${AT}/shipping/address` },
    ]);
    expect(removed.status).toBe(400);
    expect(details(removed)[0]).toMatchObject({
      field: "op",
      issue: "INVALID_PATCH_OPERATION",
    });
  });

  it("adds items and replaces the amount in one document", async () => {
    // PayPal's own two-operation example, whose totals must agree AFTER both
    // operations have been applied.
    const id = await createOrder("100.00");
    const res = await patch(id, [
      {
        op: "add",
        path: `${AT}/items`,
        value: [
          {
            name: "T-Shirt",
            unit_amount: usd("90.00"),
            tax: usd("10.00"),
            quantity: "1",
          },
          {
            name: "Shoes",
            unit_amount: usd("45.00"),
            tax: usd("5.00"),
            quantity: "2",
          },
        ],
      },
      {
        op: "replace",
        path: `${AT}/amount`,
        value: {
          ...usd("205.00"),
          breakdown: {
            item_total: usd("180.00"),
            tax_total: usd("20.00"),
            shipping: usd("5.00"),
          },
        },
      },
    ]);
    expect(res.status).toBe(204);

    const unit = await readUnit(id);
    expect((unit.items as unknown[]).length).toBe(2);
    expect(unit.amount).toMatchObject({ value: "205.00" });
    expect((await store.getOrderById(id))?.amount).toBe(205);
  });

  it("drops a field the create request does not declare from a patch value", async () => {
    // A patch `value` is free-form in `patch_request`, so the router keeps
    // it whole; the handler narrows the patched unit the way a create is
    // narrowed, and nothing undeclared is stored or read back (#378).
    const id = await createOrder("100.00");
    const res = await patch(id, [
      {
        op: "add",
        path: `${AT}/items`,
        value: [
          {
            name: "T-Shirt",
            unit_amount: usd("100.00"),
            quantity: "1",
            junk: "kept?",
          },
        ],
      },
      {
        op: "replace",
        path: `${AT}/amount`,
        value: {
          ...usd("100.00"),
          breakdown: { item_total: usd("100.00"), junk: "kept?" },
          junk: "kept?",
        },
      },
      {
        op: "add",
        path: `${AT}/shipping/address`,
        value: { country_code: "US", junk: "kept?" },
      },
    ]);
    expect(res.status).toBe(204);

    const unit = await readUnit(id);
    expect(JSON.stringify(unit)).not.toContain("junk");
    expect(unit.items).toEqual([
      { name: "T-Shirt", unit_amount: usd("100.00"), quantity: "1" },
    ]);
    expect(unit.shipping).toEqual({ address: { country_code: "US" } });
  });

  // Create and PATCH share `amountIssues` (lib/emulator/order-amount.ts), so
  // an amount create refuses is one PATCH refuses too (#811).
  it("boundary: refuses a replaced JPY amount with decimals, changing nothing", async () => {
    const id = await createOrder("100.00");
    const res = await patch(id, [
      {
        op: "replace",
        path: `${AT}/amount`,
        value: { currency_code: "JPY", value: "12.3" },
      },
    ]);
    expect(res.status).toBe(422);
    expect(details(res).map((d) => [d.field, d.issue])).toEqual([
      [`${AT}/amount/value`, "DECIMALS_NOT_SUPPORTED"],
    ]);
    expect((await readUnit(id)).amount).toEqual(usd("100.00"));
  });

  // Create and PATCH share the currency rules too (#763): unmeasured on
  // PATCH, which shares create's 400 and case rules as measured in #741.
  it.each([
    ["us1", [`${AT}/amount/currency_code`, "INVALID_CURRENCY_CODE"]],
    ["xyz", [`${AT}/amount/currency_code`, "INVALID_CURRENCY_CODE"]],
    ["INR", [undefined, "CURRENCY_NOT_SUPPORTED"]],
  ] as const)(
    "boundary: refuses a replaced amount in %s, changing nothing",
    async (code, expected) => {
      const id = await createOrder("100.00");
      const res = await patch(id, [
        {
          op: "replace",
          path: `${AT}/amount`,
          value: { currency_code: code, value: "10.00" },
        },
      ]);
      expect(res.status).toBe(422);
      expect(details(res).map((d) => [d.field, d.issue])).toEqual([expected]);
      expect((await readUnit(id)).amount).toEqual(usd("100.00"));
      expect((await store.getOrderById(id))?.currency).toBe("USD");
    },
  );

  it("happy path: takes a replaced amount in another currency the account takes", async () => {
    const id = await createOrder("100.00");
    const res = await patch(id, [
      {
        op: "replace",
        path: `${AT}/amount`,
        value: { currency_code: "eur", value: "10.00" },
      },
    ]);
    expect(res.status).toBe(204);
    expect((await readUnit(id)).amount).toEqual({
      currency_code: "EUR",
      value: "10.00",
    });
  });

  it("re-validates the money AFTER the document is applied", async () => {
    const id = await createOrder("100.00");
    const res = await patch(id, [
      {
        op: "replace",
        path: `${AT}/amount`,
        value: {
          ...usd("100.00"),
          breakdown: { item_total: usd("80.00"), shipping: usd("5.00") },
        },
      },
    ]);
    expect(res.status).toBe(422);
    expect(issue(res)).toBe("AMOUNT_MISMATCH");
    // Atomic: the refused document changed nothing.
    expect((await store.getOrderById(id))?.amount).toBe(100);
    expect(await readUnit(id)).not.toHaveProperty("items");
  });

  it("is atomic — a later operation's refusal undoes the earlier ones", async () => {
    const id = await createOrder("25.00");
    const res = await patch(id, [
      { op: "add", path: `${AT}/description`, value: "Applied first" },
      { op: "remove", path: `${AT}/custom_id` },
    ]);
    expect(res.status).toBe(400);
    expect(issue(res)).toBe("INVALID_PATCH_OPERATION");
    expect(await readUnit(id)).not.toHaveProperty("description");
  });

  it("refuses a path outside PayPal's patchable set", async () => {
    const id = await createOrder("25.00");
    for (const path of [
      `${AT}/payments`,
      `${AT}/amount/breakdown/item_total`,
      "/purchase_units",
      "/create_time",
    ]) {
      const res = await patch(id, [{ op: "replace", path, value: "x" }]);
      expect(res.status, path).toBe(422);
      expect(issue(res), path).toBe("NOT_PATCHABLE");
    }
  });

  it("names id and status as fields that can never be patched", async () => {
    const id = await createOrder("25.00");
    for (const path of ["/id", "/status"]) {
      const res = await patch(id, [{ op: "replace", path, value: "x" }]);
      expect(res.status, path).toBe(400);
      expect(details(res)[0]).toMatchObject({
        field: path,
        issue: "FIELD_NOT_PATCHABLE",
      });
    }
  });

  it("refuses a path that is not a JSON Pointer", async () => {
    const id = await createOrder("25.00");
    for (const path of [
      "purchase_units/0/amount",
      `/purchase_units/all/amount`,
    ]) {
      const res = await patch(id, [{ op: "replace", path, value: "x" }]);
      expect(res.status, path).toBe(422);
      expect(issue(res), path).toBe("INVALID_JSON_POINTER_FORMAT");
    }
  });

  it("boundary, accepts an empty patch with the 204 sandbox answers", async () => {
    // Sandbox answers `[]` with 204 on this route (#418, credentialed), and
    // the published document agrees: `patch_request` carries
    // `minItems: 0`, unlike the v1 patch families' copy, which carries no
    // bound at all. Nothing is written.
    const id = await createOrder("25.00");
    const res = await patch(id, []);
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
    expect(await readUnit(id)).toMatchObject({
      amount: { currency_code: "USD", value: "25.00" },
    });
  });

  it("boundary, applies a patch carrying a `from` the document types as a string", async () => {
    // Measured credentialed (#418, three probe rounds): sandbox answers this
    // patch 204, where the vendored `string` type made the gate answer
    // `400 /0/from INVALID_PARAMETER_SYNTAX` — a refusal PayPal does not
    // make. #257 relaxed the three v1 families and left this one alone on
    // purpose; `patch.from` is now `handlerOwned` in the checkout_orders_v2
    // slice too, so vendor the type back and this case goes red.
    const id = await createOrder("25.00");
    const res = await patch(id, [
      { op: "replace", path: `${AT}/amount`, value: usd("26.00"), from: 42 },
    ]);
    expect(res.status).toBe(204);
    expect(await readUnit(id)).toMatchObject({
      amount: { currency_code: "USD", value: "26.00" },
    });
  });

  it("boundary, refuses a `path` that is not a string with this family's own 422, one type measured and three inferred", async () => {
    // The row that separates this family from the v1 ones: sandbox answers
    // `path: 42` here `422 UNPROCESSABLE_ENTITY`, field `path`, issue
    // `INVALID_JSON_POINTER_FORMAT` (#418, credentialed), where plans,
    // subscriptions and products (Billing and Catalog v1) answer
    // `400 /0/path INVALID_PATCH_PATH` from the gate, and webhooks (since
    // #613) answer from their own handler by the JSON type of the `path`.
    // Each reading is in the tree and none is copied onto another:
    // `patch.path` is `handlerOwned` in this slice, so the handler answers
    // it.
    //
    // `42` is the MEASURED type. The object, the array and `null` are this
    // handler's extension of it and nobody has sent them to sandbox, so a
    // probe reading this file knows which three rows are still open. `null`
    // is the one worth sending: a deserializer that treats it as absent
    // would answer `PATCH_PATH_REQUIRED` instead, which is what the
    // walker's own `null` handling does on the gate side
    // (lib/emulator/openapi/schema.ts, the `object` case's property loop
    // skips null), and the handler is what makes the answer the same for
    // all four here.
    //
    // Each one is echoed back as `value`, as a string: sandbox sends
    // `value: "42"` for `path: 42` (credentialed run of 2026-10-01, #612).
    // The other three follow the walker's echo for a value it refuses,
    // JSON for an object or an array and `"null"` for null.
    const id = await createOrder("25.00");
    for (const [path, value] of [
      [42, "42"],
      [
        { pointer: `${AT}/amount` },
        JSON.stringify({ pointer: `${AT}/amount` }),
      ],
      [[AT], JSON.stringify([AT])],
      [null, "null"],
    ] as const) {
      const res = await patch(id, [
        { op: "replace", path, value: usd("27.00") },
      ]);
      expect(res.status, value).toBe(422);
      expect(body(res).name, value).toBe("UNPROCESSABLE_ENTITY");
      expect(at(details(res), 0), value).toMatchObject({
        field: "path",
        value,
        issue: "INVALID_JSON_POINTER_FORMAT",
      });
    }
    // None of them was applied.
    expect(await readUnit(id)).toMatchObject({
      amount: { currency_code: "USD", value: "25.00" },
    });
  });

  it("boundary, refuses a member that is not an object at the gate", async () => {
    // `400 /0 MALFORMED_REQUEST_JSON`, the answer sandbox gives on all five
    // patch routes the #418 probe sent it to: one name across both patch
    // vocabularies, where the walker's own name for a non-object was
    // INVALID_PARAMETER_SYNTAX.
    const id = await createOrder("25.00");
    const res = await patch(id, ["not an object"]);
    expect(res.status).toBe(400);
    expect(at(details(res), 0)).toMatchObject({
      field: "/0",
      issue: "MALFORMED_REQUEST_JSON",
    });
  });

  it("accepts the index form of the unit selector, and refuses a reference_id that names nothing", async () => {
    const id = await createOrder("25.00");
    expect(
      (
        await patch(id, [
          {
            op: "replace",
            path: "/purchase_units/0/amount",
            value: usd("26.00"),
          },
        ])
      ).status,
    ).toBe(204);

    const res = await patch(id, [
      {
        op: "replace",
        path: "/purchase_units/@reference_id=='seat-upgrade'/amount",
        value: usd("27.00"),
      },
    ]);
    expect(res.status).toBe(422);
    expect(issue(res)).toBe("REFERENCE_ID_NOT_FOUND");
  });

  it("requires an op, a path, and a value where the operation needs one", async () => {
    const id = await createOrder("25.00");

    // `op` is the vendored `patch` schema's since #227, so the field is the
    // JSON pointer into the request — the array index included — where the
    // handler said `op` and put the operation's number in the description.
    // Every bad operation is reported, not just the first. Sandbox names
    // `/op` rather than `/0/op` on this route, a difference the contract
    // suite records rather than this file (#418).
    const noOp = await patch(id, [{ path: `${AT}/description`, value: "x" }]);
    expect(noOp.status).toBe(400);
    expect(details(noOp)[0]).toMatchObject({
      field: "/0/op",
      issue: "MISSING_REQUIRED_PARAMETER",
    });

    const badOp = await patch(id, [
      { op: "increment", path: `${AT}/description`, value: "x" },
      { op: "   ", path: `${AT}/description`, value: "x" },
    ]);
    expect(badOp.status).toBe(400);
    expect(details(badOp).map((d) => [d.field, d.issue])).toEqual([
      ["/0/op", "INVALID_PARAMETER_VALUE"],
      ["/1/op", "INVALID_PARAMETER_VALUE"],
    ]);

    // An ABSENT `path` is the HANDLER's refusal and always was: `patch`
    // requires `op` alone, so nothing at the gate ever looked for one, and
    // making `patch.path` handlerOwned in #418 could not move this row. It
    // is asserted here so that claim is checked rather than argued.
    const noPath = await patch(id, [{ op: "replace", value: "x" }]);
    expect(noPath.status).toBe(422);
    expect(issue(noPath)).toBe("PATCH_PATH_REQUIRED");

    const noValue = await patch(id, [{ op: "add", path: `${AT}/description` }]);
    expect(noValue.status).toBe(422);
    expect(issue(noValue)).toBe("PATCH_VALUE_REQUIRED");
    expect(at(details(noValue), 0).field).toBe(`${AT}/description`);
  });

  it("refuses an operation the field does not accept", async () => {
    const id = await createOrder("25.00");
    // amount is replace-only; items may not be moved; soft_descriptor has no
    // `add`; a payee email may only be replaced.
    for (const operation of [
      { op: "add", path: `${AT}/amount`, value: usd("1.00") },
      { op: "move", path: `${AT}/items`, from: `${AT}/amount` },
      { op: "add", path: `${AT}/soft_descriptor`, value: "SAMPLE" },
    ]) {
      const res = await patch(id, [operation]);
      expect(res.status, operation.op).toBe(400);
      expect(details(res)[0]).toMatchObject({
        field: "op",
        issue: "INVALID_PATCH_OPERATION",
      });
    }
  });

  it("applies RFC 6902's presence rules, in PayPal's own words", async () => {
    const id = await createOrder("25.00");

    const replaceAbsent = await patch(id, [
      { op: "replace", path: `${AT}/description`, value: "x" },
    ]);
    expect(replaceAbsent.status).toBe(400);
    expect(at(details(replaceAbsent), 0).description).toContain("use add");

    expect(
      (await patch(id, [{ op: "add", path: `${AT}/description`, value: "x" }]))
        .status,
    ).toBe(204);

    const addPresent = await patch(id, [
      { op: "add", path: `${AT}/description`, value: "y" },
    ]);
    expect(addPresent.status).toBe(400);
    expect(at(details(addPresent), 0).description).toContain("use replace");
  });

  it("replaces the payee email, and refuses the intent outright", async () => {
    const id = await createOrder("25.00");
    expect(
      (
        await patch(id, [
          {
            op: "replace",
            path: `${AT}/payee/email_address`,
            value: "merchant@business.example.com",
          },
        ])
      ).status,
    ).toBe(204);
    // The patched email, plus the account's own merchant id — every purchase
    // unit carries both on sandbox, and offline there is one account whose id
    // a named payee could resolve to (issue #218 C).
    expect((await readUnit(id)).payee).toEqual({
      email_address: "merchant@business.example.com",
      merchant_id: "STUDMERCHANT2",
    });

    // Replacing intent with the same value is a no-op PayPal accepts …
    expect(
      (await patch(id, [{ op: "replace", path: "/intent", value: "CAPTURE" }]))
        .status,
    ).toBe(204);
    // … and changing it is not something an order can do.
    const changed = await patch(id, [
      { op: "replace", path: "/intent", value: "AUTHORIZE" },
    ]);
    expect(changed.status).toBe(422);
    expect(issue(changed)).toBe("CANNOT_MODIFY_INTENT");
    expect((await store.getOrderById(id))?.intent).toBe("CAPTURE");
  });

  it("refuses a payer patch once the buyer has approved", async () => {
    const before = await createOrder("25.00");
    expect(
      (
        await patch(before, [
          {
            op: "replace",
            path: "/payer",
            value: { email_address: "new-buyer@personal.example.com" },
          },
        ])
      ).status,
    ).toBe(204);
    expect((await store.getOrderById(before))?.customer).toBe(
      "new-buyer@personal.example.com",
    );

    const after = await approvedOrder("25.00");
    const res = await patch(after, [
      {
        op: "replace",
        path: "/payer",
        value: { email_address: "too-late@personal.example.com" },
      },
    ]);
    expect(res.status).toBe(422);
    expect(issue(res)).toBe("PAYER_PATCH_NOT_ALLOWED");
  });

  it("refuses a body that is not an array of operations", async () => {
    const id = await createOrder("25.00");
    const res = await call("PATCH", ["v2", "checkout", "orders", id], {
      op: "replace",
      path: `${AT}/amount`,
    });
    expect(res.status).toBe(400);
    expect(details(res)[0]).toMatchObject({ issue: "MALFORMED_REQUEST_JSON" });
    // `field: "/"` — PayPal reports a malformed body against the body
    // itself, and that IS the pointer it writes: sandbox answers this exact
    // request `{"field":"/","location":"body","issue":
    // "MALFORMED_REQUEST_JSON"}` (PR #259, credentialed). This assertion
    // said `undefined` until then, which is what the handler used to send.
    expect(at(details(res), 0).field).toBe("/");
  });

  it("accepts an empty document as the no-op PayPal's schema allows", async () => {
    const id = await createOrder("25.00");
    expect((await patch(id, [])).status).toBe(204);
    expect((await store.getOrderById(id))?.amount).toBe(25);
  });

  it("holds shipping options to their own documented rules", async () => {
    const id = await createOrder("25.00");
    const option = (
      overrides: Record<string, unknown> = {},
    ): Record<string, unknown> => ({
      id: "SHIP-STD",
      label: "Standard",
      selected: true,
      amount: usd("5.00"),
      ...overrides,
    });

    const noSelectedFlag = await patch(id, [
      {
        op: "add",
        path: `${AT}/shipping/options`,
        value: [{ id: "SHIP-STD", label: "Standard" }],
      },
    ]);
    expect(noSelectedFlag.status).toBe(400);
    expect(details(noSelectedFlag)[0]).toMatchObject({
      field: `${AT}/shipping/options/0/selected`,
      issue: "MISSING_REQUIRED_PARAMETER",
    });

    const noneSelected = await patch(id, [
      {
        op: "add",
        path: `${AT}/shipping/options`,
        value: [option({ selected: false })],
      },
    ]);
    expect(noneSelected.status).toBe(422);
    expect(issues(noneSelected)).toContain("SHIPPING_OPTION_NOT_SELECTED");

    const twoSelected = await patch(id, [
      {
        op: "add",
        path: `${AT}/shipping/options`,
        value: [option(), option({ id: "SHIP-EXP", label: "Express" })],
      },
    ]);
    expect(twoSelected.status).toBe(422);
    expect(issues(twoSelected)).toContain("MULTIPLE_SHIPPING_OPTION_SELECTED");

    const duplicate = await patch(id, [
      {
        op: "add",
        path: `${AT}/shipping/options`,
        value: [option(), option({ selected: false })],
      },
    ]);
    expect(duplicate.status).toBe(422);
    expect(issues(duplicate)).toContain("DUPLICATE_SHIPPING_OPTION_ID");

    // A selected option has to be the shipping the breakdown charges for.
    const mismatched = await patch(id, [
      {
        op: "replace",
        path: `${AT}/amount`,
        value: {
          ...usd("25.00"),
          breakdown: { item_total: usd("20.00"), shipping: usd("5.00") },
        },
      },
      {
        op: "add",
        path: `${AT}/shipping/options`,
        value: [option({ amount: usd("9.00") })],
      },
    ]);
    expect(mismatched.status).toBe(422);
    expect(issues(mismatched)).toContain(
      "PREFERRED_SHIPPING_OPTION_AMOUNT_MISMATCH",
    );

    const agreeing = await patch(id, [
      {
        op: "replace",
        path: `${AT}/amount`,
        value: {
          ...usd("25.00"),
          breakdown: { item_total: usd("20.00"), shipping: usd("5.00") },
        },
      },
      { op: "add", path: `${AT}/shipping/options`, value: [option()] },
    ]);
    expect(agreeing.status).toBe(204);
  });
});
