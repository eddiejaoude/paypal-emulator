/**
 * The contracts themselves — every call this suite makes, and what must be
 * true of the answer on BOTH surfaces.
 *
 * Scope was the maintainer's, recorded on issue #1: everything a merchant's
 * server does BEFORE the buyer approves, because sandbox has no headless
 * buyer approval. #624 widened it to the money path a card reaches without
 * one: on 2026-10-01 the contract app answered a card `payment_source` with
 * `201 COMPLETED` and a captured payment (three creates for #433, then a
 * capture, refund, card authorize, authorization capture and void probed for
 * #624), so the Orders v2 scenario now captures an order through a card,
 * tracks it and refunds it. #691 added the authorization path once the
 * emulator authorized a card AUTHORIZE order in its create call as sandbox
 * does. Whether that rests on Advanced Credit and Debit Card being enabled
 * on the app or on sandbox accepting a card without it, the API cannot tell;
 * the dashboard can, and nobody has read it yet. What is still absent: a
 * successful `/capture` or `/authorize` on an order, which needs the buyer
 * approval sandbox cannot give.
 *
 * Two rules for writing a step's `expect`:
 *
 *  1. Assert what an integration BRANCHES on, not what a response happens to
 *     contain. A status, an error `name`, a `details[].issue` + `field`, the
 *     presence of the link the next call follows. Ids, timestamps and hrefs
 *     differ between the surfaces by construction.
 *  2. Assert only what BOTH surfaces owe. Where PayPal's own name for a
 *     refusal is not knowable without a credentialed run — Disputes v1
 *     answers `VALIDATION_ERROR` where the gated families answer
 *     `INVALID_REQUEST` — the shared assertion checks the envelope and the
 *     DRIFT DIFF reports the exact difference. Guessing in an assertion
 *     turns one unknown into a red suite; recording it in the diff turns it
 *     into a fix.
 *
 * And one rule for READING a past run, because this suite's own output is
 * evidence and has now been cited three times: a step that compared clean is
 * a measurement of every projected field, since `driftEntries` compares them
 * exactly and an undeclared difference fails. But a step also passes when
 * the EMULATOR chain broke earlier — the comparison is skipped with a
 * console.warn — so a green step is evidence only alongside one of two
 * things: a printed `formatDrift` for that step (which lists every entry
 * there was), or the offline runner green at the same commit
 * (tests/unit/contract-emulator.test.ts, which proves the emulator half
 * ran). Without one of those, a green step says nothing.
 */

import { expect } from "vitest";
import { WEBHOOK_EVENTS } from "@/types";
import { knownDriftFor } from "@/lib/emulator/known-drift";
import type { Scenario, ScenarioContext, ScenarioStep } from "./scenario";
import type { ContractExchange } from "./exchange";

// ─── Reading a response ──────────────────────────────────────────────────────

/** The body as an object, or a failure that says what arrived instead. */
function object(exchange: ContractExchange): Record<string, unknown> {
  const body = exchange.body;
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Error(
      `Expected a JSON object body, got ${
        body === null ? "an empty body" : typeof body
      }`,
    );
  }
  return body as Record<string, unknown>;
}

/** A required string field, or a failure naming it. */
function text(exchange: ContractExchange, field: string): string {
  const value = object(exchange)[field];
  if (typeof value !== "string" || value === "") {
    throw new Error(
      `Expected a non-empty string "${field}", got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/** A list endpoint's array (`plans`, `webhooks`), or a failure naming it. */
function listOf(exchange: ContractExchange, field: string): unknown[] {
  const value = object(exchange)[field];
  if (!Array.isArray(value)) {
    throw new Error(
      `Expected a ${field}[] array, got ${JSON.stringify(value)?.slice(0, 80)}`,
    );
  }
  return value;
}

/**
 * A list element's `product_id`, through a guard rather than an asserted
 * shape: an element that is not an object with one reads as `undefined` and
 * fails the assertion that asked for it, which is the point — a response that
 * dropped the field must not read as though it had kept it.
 */
function productIdOf(entry: unknown): unknown {
  return typeof entry === "object" && entry !== null && "product_id" in entry
    ? entry.product_id
    : undefined;
}

/**
 * One element of a list body, by id — what `compareSubject` narrows a list
 * response down to so the diff is about this run's resource and not about
 * which other resources the account happens to hold.
 *
 * Returns a marker rather than throwing when it is absent: the step's own
 * `expect` has already asserted the element is there, and a comparison that
 * threw here would report a harness error where the assertion has a better
 * message.
 */
function elementById(body: unknown, field: string, id: string): unknown {
  const container =
    typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)[field]
      : undefined;
  if (!Array.isArray(container)) return { "(no list)": field };
  return (
    container.find(
      (entry) =>
        typeof entry === "object" &&
        entry !== null &&
        (entry as { id?: unknown }).id === id,
    ) ?? { "(not in list)": field }
  );
}

/**
 * The body's top-level keys, sorted: what a minimal answer is asserted on,
 * because "nothing but these" is the contract the `Prefer` default makes.
 */
function topKeys(exchange: ContractExchange): string[] {
  return Object.keys(object(exchange)).sort();
}

/** `rel method` for every link the body offers. */
function linkRels(exchange: ContractExchange): string[] {
  const links = object(exchange).links;
  if (!Array.isArray(links)) {
    throw new Error("Expected a links array (HATEOAS is part of the contract)");
  }
  return links.map((link) => {
    const entry = link as { rel?: unknown; method?: unknown };
    return typeof entry.rel === "string" ? entry.rel : "(no rel)";
  });
}

/**
 * Where the body's `up` link points: the parent an integration follows it
 * to. The base differs between the surfaces by construction (sandbox's host,
 * the emulator's `/api/mock`), the path after it does not, so a step asserts
 * the parent by the href's tail.
 */
function upHref(exchange: ContractExchange): string {
  const links = object(exchange).links;
  const up: unknown = Array.isArray(links)
    ? links.find(
        (link: unknown) =>
          typeof link === "object" &&
          link !== null &&
          "rel" in link &&
          link.rel === "up",
      )
    : undefined;
  const href =
    typeof up === "object" && up !== null && "href" in up ? up.href : undefined;
  if (typeof href !== "string") {
    throw new Error(`Expected an up link, got ${JSON.stringify(links)}`);
  }
  return href;
}

/**
 * `supplementary_data.related_ids`, through guards: a body that dropped any
 * level of it reads as `undefined` and fails the assertion that asked for it.
 */
function relatedIds(exchange: ContractExchange): unknown {
  const supplementary: unknown = object(exchange).supplementary_data;
  return typeof supplementary === "object" &&
    supplementary !== null &&
    "related_ids" in supplementary
    ? supplementary.related_ids
    : undefined;
}

/** `details[]` as `{ field, issue }`, or a failure when there are none. */
function issues(
  exchange: ContractExchange,
): Array<{ field: string | null; issue: string }> {
  const details = object(exchange).details;
  if (!Array.isArray(details) || details.length === 0) {
    throw new Error(
      "Expected a non-empty details[] — an error an integration can branch on",
    );
  }
  return details.map((detail) => {
    const entry = detail as { field?: unknown; issue?: unknown };
    if (typeof entry.issue !== "string" || entry.issue === "") {
      throw new Error(
        `A details[] entry carries no issue: ${JSON.stringify(detail)}`,
      );
    }
    return {
      field: typeof entry.field === "string" ? entry.field : null,
      issue: entry.issue,
    };
  });
}

/**
 * The envelope every PayPal refusal wears, whatever it is called.
 *
 * Used where the exact `name` and status differ between the surfaces (or are
 * not knowable without a credentialed run): this proves the request was
 * REFUSED and that the refusal is machine-readable, and the drift diff prints
 * the precise difference for whoever fixes the emulator.
 */
function expectRefusal(exchange: ContractExchange): void {
  expect(exchange.status).toBeGreaterThanOrEqual(400);
  expect(exchange.status).toBeLessThan(500);
  expect(text(exchange, "name")).not.toBe("");
  expect(issues(exchange).length).toBeGreaterThan(0);
}

/** The `debug_id` PayPal stamps on an error, which a support ticket quotes. */
function expectDebugId(exchange: ContractExchange): void {
  expect(
    exchange.debugId,
    "every error response must carry a debug id (header or body)",
  ).not.toBeNull();
}

// ─── Shared request bodies ───────────────────────────────────────────────────

/** A minimal, valid Orders v2 create body. `.00` cents: no magic amount. */
function orderBody(intent: "CAPTURE" | "AUTHORIZE"): Record<string, unknown> {
  return {
    intent,
    purchase_units: [
      {
        reference_id: "default",
        amount: { currency_code: "USD", value: "10.00" },
      },
    ],
  };
}

/**
 * The card both surfaces charge in the money-path steps: a Visa from
 * PayPal's own sandbox test card list, the first approved card in
 * lib/test-cards.ts, so the emulator treats it as a plain card (no 3D Secure
 * case, and no rejection trigger in the name). #433's creates and #624's
 * probes used 4111111111111111, which sandbox also captures but PayPal does
 * not list; the contract steps send a card PayPal documents. A sandbox card
 * moves no money, and the redaction gate masks the number in everything the
 * suite prints (tests/contract/support/redact.ts).
 * https://developer.paypal.com/tools/sandbox/card-testing/#test-card-numbers
 */
const CONTRACT_CARD = {
  number: "4012888888881881",
  expiry: "2030-12",
  name: "PayPal Emulator Contract",
  billing_address: {
    address_line_1: "1 Main St",
    admin_area_2: "San Jose",
    admin_area_1: "CA",
    postal_code: "95131",
    country_code: "US",
  },
};

/**
 * Where a buyer goes after `payer-action`, in the field PayPal's current
 * Orders v2 flow names it in. Never visited: sandbox has no headless buyer,
 * so the URLs only have to be well-formed.
 * https://developer.paypal.com/docs/api/orders/v2/#definition-paypal_wallet_experience_context
 */
const PAYPAL_EXPERIENCE = {
  return_url: "https://example.com/emulator-contract/return",
  cancel_url: "https://example.com/emulator-contract/cancel",
};

/**
 * The first entry of a list inside the order's first purchase unit
 * (`payments.captures`, `payments.authorizations`, `shipping.trackers`), or a
 * failure that says what was there instead.
 */
function firstInUnit(
  exchange: ContractExchange,
  parent: "payments" | "shipping",
  list: "captures" | "authorizations" | "trackers",
): Record<string, unknown> {
  const units = object(exchange).purchase_units;
  const unit: unknown = Array.isArray(units) ? units[0] : undefined;
  const container: unknown =
    typeof unit === "object" && unit !== null && parent in unit
      ? (unit as Record<string, unknown>)[parent]
      : undefined;
  const entries: unknown =
    typeof container === "object" && container !== null && list in container
      ? (container as Record<string, unknown>)[list]
      : undefined;
  const first: unknown = Array.isArray(entries) ? entries[0] : undefined;
  if (typeof first !== "object" || first === null) {
    throw new Error(
      `Expected purchase_units[0].${parent}.${list}[0], got ` +
        `${JSON.stringify(container)?.slice(0, 120)}`,
    );
  }
  return first as Record<string, unknown>;
}

/**
 * `purchase_units[0].amount.currency_code`, through guards: a body that
 * dropped any level of it reads as `undefined` and fails the assertion that
 * asked for it.
 */
function firstUnitCurrency(exchange: ContractExchange): unknown {
  const units = object(exchange).purchase_units;
  const unit: unknown = Array.isArray(units) ? units[0] : undefined;
  const amount: unknown =
    typeof unit === "object" && unit !== null && "amount" in unit
      ? unit.amount
      : undefined;
  return typeof amount === "object" &&
    amount !== null &&
    "currency_code" in amount
    ? amount.currency_code
    : undefined;
}

/** A required string id on a nested entry, or a failure naming where. */
function idOf(entry: Record<string, unknown>, where: string): string {
  const id = entry.id;
  if (typeof id !== "string" || id === "") {
    throw new Error(`Expected a non-empty ${where}.id, got ${String(id)}`);
  }
  return id;
}

/**
 * `Prefer: return=representation`, on the steps that compare the whole
 * resource.
 *
 * PayPal's default answer to every call that declares `Prefer` is MINIMAL
 * (id, status and links, plus `create_time` on a subscription, and a little
 * more on a plan, a product and an order money moved on), and the emulator
 * answers the same since #847 (lib/emulator/prefer.ts). The steps that
 * assert or compare fields only the full resource carries (`intent`,
 * `plan_id`, a plan's billing cycles, a capture's amount) send this header,
 * which is PayPal's own documented way to ask for them and what PayPal Emulator's own
 * client sends when it needs them (lib/paypal-api.ts). The first credentialed
 * run failed "create a subscription" on `plan_id` being absent for exactly
 * that reason (issue #218 B.1).
 *
 * The minimal default has steps of its own, named for it: an order create
 * and its replay asking for the representation, a header value Orders v2
 * refuses, a refund, an authorization capture, a card create, the void's
 * representation, a subscription create and the plan list.
 */
const REPRESENTATION = { prefer: "return=representation" };

// ─── OAuth ───────────────────────────────────────────────────────────────────

const oauthSteps: ScenarioStep[] = [
  {
    name: "token exchange",
    request: () => ({
      method: "POST",
      path: "/v1/oauth2/token",
      auth: "basic",
      form: { grant_type: "client_credentials" },
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(200);
      expect(text(exchange, "access_token")).not.toBe("");
      expect(text(exchange, "token_type")).toBe("Bearer");
      expect(text(exchange, "scope")).not.toBe("");
      expect(typeof object(exchange).expires_in).toBe("number");
      expect(Number(object(exchange).expires_in)).toBeGreaterThan(0);
    },
  },
  {
    name: "token exchange with a wrong secret",
    sandboxOnly:
      "offline there are no credentials to verify, so the emulator accepts " +
      "any non-empty pair by design (lib/emulator/handlers/oauth.ts) — the " +
      "invalid_client contract can only be asserted against PayPal",
    request: () => ({
      method: "POST",
      path: "/v1/oauth2/token",
      auth: "basic-invalid",
      form: { grant_type: "client_credentials" },
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(401);
      // The token endpoint speaks OAuth 2.0's error format, not PayPal's REST
      // one — the distinction lib/emulator/auth.ts mirrors.
      expect(text(exchange, "error")).toBe("invalid_client");
    },
  },
  {
    name: "a call carrying a token PayPal never minted",
    request: () => ({
      method: "GET",
      path: "/v2/checkout/orders/8VE93174MP426800V",
      auth: "bearer-invalid",
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(401);
      // A bearer token PayPal never minted is refused by the GATEWAY, before
      // the REST surface sees it, so the answer is OAuth 2.0's error format
      // and not PayPal's own AUTHENTICATION_FAILURE envelope. Probed without
      // credentials and recorded on issue #218 B.3, all four cases:
      //   no Authorization header  → AUTHENTICATION_FAILURE (no debug_id)
      //   Bearer <not a jwt>       → invalid_token, "Token signature
      //                              verification failed"
      //   Bearer <well-formed>     → invalid_token, "The token passed in was
      //                              not found in the system"
      //   Basic <anything>         → invalid_client
      // Only `error` is asserted: the DESCRIPTION distinguishes a malformed
      // token from an unknown one, and an offline token is neither a JWT nor
      // known, so pinning it would pin PayPal's phrasing rather than the
      // contract a client branches on.
      expect(text(exchange, "error")).toBe("invalid_token");
    },
  },
];

export const oauthScenario: Scenario = {
  name: "OAuth 2.0 token exchange",
  steps: oauthSteps,
};

// ─── Orders v2 ───────────────────────────────────────────────────────────────

const orderSteps: ScenarioStep[] = [
  {
    name: "create a CAPTURE order",
    request: (context) => ({
      method: "POST",
      path: "/v2/checkout/orders",
      json: orderBody("CAPTURE"),
      requestId: context.requestId("order-capture-create"),
      headers: REPRESENTATION,
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(201);
      expect(text(exchange, "id")).not.toBe("");
      expect(text(exchange, "status")).toBe("CREATED");
      // The link the buyer is sent to. Without it there is no flow at all,
      // which is why it is asserted rather than merely compared.
      expect(linkRels(exchange)).toContain("approve");
      expect(linkRels(exchange)).toContain("self");
    },
    capture: (exchange, context) => {
      context.set("captureOrderId", text(exchange, "id"));
    },
  },
  {
    name: "replay the create with the same PayPal-Request-Id",
    request: (context) => ({
      method: "POST",
      path: "/v2/checkout/orders",
      json: orderBody("CAPTURE"),
      // The SAME id as the create above: PayPal answers the ORIGINAL
      // response, and answers a replayed 201 with 200 — "a successful
      // response to an idempotent request".
      // https://developer.paypal.com/api/rest/requests/#link-idempotency
      requestId: context.requestId("order-capture-create"),
      headers: REPRESENTATION,
    }),
    expect: (exchange, context) => {
      expect(exchange.status).toBe(200);
      expect(text(exchange, "id")).toBe(context.get("captureOrderId"));
    },
  },
  {
    name: "read the order back",
    request: (context) => ({
      method: "GET",
      path: `/v2/checkout/orders/${context.get("captureOrderId")}`,
    }),
    expect: (exchange, context) => {
      expect(exchange.status).toBe(200);
      expect(text(exchange, "id")).toBe(context.get("captureOrderId"));
      expect(text(exchange, "status")).toBe("CREATED");
      expect(text(exchange, "intent")).toBe("CAPTURE");
    },
  },
  // ── The minimal default (#847) ───────────────────────────────────────────
  //
  // A create with no `Prefer` answers id, status and links and nothing else,
  // which is what an integration reads unless it asks for more. A replay
  // answers the shape the REPLAY asks for, and Orders v2 refuses a header
  // value outside its three tokens before it reads the body. Measured on
  // 2026-10-09 by hand before these steps existed; the steps keep it held.
  {
    name: "create a CAPTURE order with no Prefer header, the minimal default",
    request: (context) => ({
      method: "POST",
      path: "/v2/checkout/orders",
      json: orderBody("CAPTURE"),
      requestId: context.requestId("order-minimal-create"),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(201);
      expect(topKeys(exchange)).toEqual(["id", "links", "status"]);
      expect(text(exchange, "status")).toBe("CREATED");
      expect(linkRels(exchange)).toContain("approve");
    },
    capture: (exchange, context) => {
      context.set("minimalOrderId", text(exchange, "id"));
    },
  },
  {
    name: "replay the minimal create asking for the representation",
    request: (context) => ({
      method: "POST",
      path: "/v2/checkout/orders",
      json: orderBody("CAPTURE"),
      requestId: context.requestId("order-minimal-create"),
      headers: REPRESENTATION,
    }),
    expect: (exchange, context) => {
      expect(exchange.status).toBe(200);
      expect(text(exchange, "id")).toBe(context.get("minimalOrderId"));
      expect(text(exchange, "intent")).toBe("CAPTURE");
      expect(firstUnitCurrency(exchange)).toBe("USD");
    },
  },
  {
    name: "create an order with a Prefer value Orders v2 refuses",
    request: (context) => ({
      method: "POST",
      path: "/v2/checkout/orders",
      json: orderBody("CAPTURE"),
      requestId: context.requestId("order-prefer-refused"),
      // Upper case: the Payments v2 refund and the v1 families read it, and
      // Orders v2 does not.
      headers: { prefer: "RETURN=REPRESENTATION" },
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(400);
      expect(text(exchange, "name")).toBe("INVALID_REQUEST");
      expect(issues(exchange)).toEqual([
        { field: "prefer", issue: "INVALID_PARAMETER_VALUE" },
      ]);
      expectDebugId(exchange);
    },
  },
  // ── The patch routes' body layer (#418) ──────────────────────────────────
  //
  // Four rows a credentialed probe measured on this route, and the reason
  // they are steps rather than a paragraph: two of them changed what the
  // emulator ACCEPTS, and an acceptance is only worth anything if something
  // sends the request. Orders v2's refusal shapes are its OWN, not the v1
  // families' with a different path: it points at `/op` where they point at
  // `/0/op`, and it answers a wrong-typed `path` 422 where they answer 400.
  // The billing steps below pin the v1 readings, deliberately in the same
  // run, so neither can be read as the other.
  {
    name: "patch an order with an empty patch array, the no-op boundary",
    request: (context) => ({
      method: "PATCH",
      path: `/v2/checkout/orders/${context.get("captureOrderId")}`,
      json: [],
      requestId: context.requestId("order-patch-empty"),
    }),
    expect: (exchange) => {
      // Measured at sandbox (#418): `[]` is 204 here, as it is on the three
      // v1 patch families. The emulator's own answer was not measured in
      // that probe and is the published document's: `patch_request` carries
      // `minItems: 0` on this route, where the v1 copy carries no bound, so
      // the document and the measurement agree and this step is what keeps
      // them agreeing.
      expect(exchange.status).toBe(204);
      expect(exchange.body).toBeNull();
    },
  },
  {
    name: "patch an order with a `from` the document types as a string",
    request: (context) => ({
      method: "PATCH",
      path: `/v2/checkout/orders/${context.get("captureOrderId")}`,
      json: [
        {
          op: "replace",
          path: "/purchase_units/@reference_id=='default'/amount",
          value: { currency_code: "USD", value: "11.00" },
          from: 42,
        },
      ],
      requestId: context.requestId("order-patch-wrong-typed-from"),
    }),
    expect: (exchange) => {
      // Sandbox applies it and answers 204 (#418, credentialed), which is
      // also the successful-patch step this route never had. The emulator
      // agrees because `patch.from` is `handlerOwned` in the
      // checkout_orders_v2 slice, the relaxation #257 made on the three v1
      // families and left this one out of: vendor the type back and this
      // goes red.
      expect(exchange.status).toBe(204);
      expect(exchange.body).toBeNull();
    },
  },
  {
    name: "patch an order with a `path` that is not a string, the pointer-type boundary",
    request: (context) => ({
      method: "PATCH",
      path: `/v2/checkout/orders/${context.get("captureOrderId")}`,
      json: [{ op: "replace", path: 42, value: "SAMPLE" }],
      requestId: context.requestId("order-patch-wrong-typed-path"),
    }),
    expect: (exchange) => {
      // This family's own reading, measured (#418): 422 and the FIELD named
      // without its index, where the Billing and Catalog v1 families answer
      // `400 /0/path INVALID_PATCH_PATH` from the gate and Webhooks v1
      // (since #613) answers by the JSON type of the `path` from its own
      // handler. The emulator answers it from
      // lib/emulator/handlers/orders.ts, which had this refusal written all
      // along and could not reach it while the vendored `patch.path` type
      // made the gate answer a 400 first.
      expect(exchange.status).toBe(422);
      expect(text(exchange, "name")).toBe("UNPROCESSABLE_ENTITY");
      expect(issues(exchange)).toContainEqual({
        field: "path",
        issue: "INVALID_JSON_POINTER_FORMAT",
      });
      expectDebugId(exchange);
    },
  },
  {
    name: "patch an order with an op the document does not publish",
    request: (context) => ({
      method: "PATCH",
      path: `/v2/checkout/orders/${context.get("captureOrderId")}`,
      json: [{ op: "banana", path: "/intent", value: "CAPTURE" }],
      requestId: context.requestId("order-patch-unpublished-op"),
    }),
    expect: (exchange) => {
      // The envelope and the NAME both surfaces send, measured (#418):
      // `400 INVALID_REQUEST` with `INVALID_PARAMETER_VALUE`. Where they
      // differ is the pointer, which is the entry below — so the pointer is
      // not asserted here.
      expect(exchange.status).toBe(400);
      expect(text(exchange, "name")).toBe("INVALID_REQUEST");
      expect(issues(exchange).map((one) => one.issue)).toContain(
        "INVALID_PARAMETER_VALUE",
      );
      expectDebugId(exchange);
    },
    knownDrift: knownDriftFor(
      "patch an order with an op the document does not publish",
    ),
  },
  {
    name: "patch an order with a member that is not an object",
    request: (context) => ({
      method: "PATCH",
      path: `/v2/checkout/orders/${context.get("captureOrderId")}`,
      json: ["not an object"],
      requestId: context.requestId("order-patch-non-object-member"),
    }),
    expect: (exchange) => {
      // One name across both patch vocabularies, measured on all five patch
      // routes the #418 probe sent it to: `400 /0 MALFORMED_REQUEST_JSON`.
      // The emulator said INVALID_PARAMETER_SYNTAX until #418 named the
      // `patch` type in MISMATCH_ISSUES.
      expect(exchange.status).toBe(400);
      expect(issues(exchange)).toContainEqual({
        field: "/0",
        issue: "MALFORMED_REQUEST_JSON",
      });
      expectDebugId(exchange);
    },
    knownDrift: knownDriftFor(
      "patch an order with a member that is not an object",
    ),
  },
  {
    name: "capture an order the buyer has not approved",
    request: (context) => ({
      method: "POST",
      path: `/v2/checkout/orders/${context.get("captureOrderId")}/capture`,
      json: {},
    }),
    expect: (exchange) => {
      // The refusal every integration must handle, and the one CONTRIBUTING
      // names as the emulator's fidelity example.
      expect(exchange.status).toBe(422);
      expect(text(exchange, "name")).toBe("UNPROCESSABLE_ENTITY");
      expect(issues(exchange).map((detail) => detail.issue)).toContain(
        "ORDER_NOT_APPROVED",
      );
      expectDebugId(exchange);
    },
  },
  {
    name: "create an AUTHORIZE order",
    request: (context) => ({
      method: "POST",
      path: "/v2/checkout/orders",
      json: orderBody("AUTHORIZE"),
      requestId: context.requestId("order-authorize-create"),
      headers: REPRESENTATION,
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(201);
      expect(text(exchange, "status")).toBe("CREATED");
      expect(text(exchange, "intent")).toBe("AUTHORIZE");
      expect(linkRels(exchange)).toContain("approve");
    },
  },
  {
    name: "create an order with no purchase_units",
    request: (context) => ({
      method: "POST",
      path: "/v2/checkout/orders",
      json: { intent: "CAPTURE" },
      requestId: context.requestId("order-missing-units"),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(400);
      // Orders v2 names a schema refusal INVALID_REQUEST (its own error
      // reference), which is what the emulator's validator answers too.
      expect(text(exchange, "name")).toBe("INVALID_REQUEST");
      expect(issues(exchange)).toContainEqual({
        field: "/purchase_units",
        issue: "MISSING_REQUIRED_PARAMETER",
      });
      expectDebugId(exchange);
    },
  },
  {
    name: "create an order with a two-letter currency code",
    request: (context) => ({
      method: "POST",
      path: "/v2/checkout/orders",
      json: {
        intent: "CAPTURE",
        purchase_units: [
          {
            reference_id: "default",
            amount: { currency_code: "US", value: "10.00" },
          },
        ],
      },
      requestId: context.requestId("order-bad-currency"),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(400);
      // WHICH schema rule catches a two-letter code is the API's business,
      // and this step is the reason the emulator answers Orders v2 with
      // INVALID_STRING_LENGTH and Subscriptions v1 with
      // INVALID_PARAMETER_VALUE (#228) rather than one name everywhere: the
      // comparison below is EXACT on the `field`+`issue` set and carries no
      // `knownDrift`, and PR #219's credentialed runs passed it 31/31 while
      // the emulator answered INVALID_STRING_LENGTH. A passing comparison is
      // a measurement, so a vocabulary change that flipped this name would
      // have failed the next run — the family scoping in
      // lib/emulator/openapi/index.ts is what this step measured.
      //
      // The shared assertion stays with what both surfaces owe, because the
      // name is already compared: the OFFENDING FIELD IS NAMED, so a client
      // can point the payer at the input to fix.
      expect(
        issues(exchange).map((detail) => detail.field ?? ""),
        "the offending field must be named, or a client cannot show the user " +
          "which input to fix",
      ).toContainEqual(expect.stringContaining("currency_code"));
    },
  },
  {
    name: "create an order with a three-decimal amount",
    request: (context) => ({
      method: "POST",
      path: "/v2/checkout/orders",
      json: {
        intent: "CAPTURE",
        purchase_units: [
          {
            reference_id: "default",
            amount: { currency_code: "USD", value: "12.345" },
          },
        ],
      },
      requestId: context.requestId("order-three-decimals"),
    }),
    expect: (exchange) => {
      // A well-formed decimal is past the 400 rules on Orders v2, so the
      // places are a business refusal: 422 DECIMAL_PRECISION on the value,
      // not 400 INVALID_PARAMETER_SYNTAX (credentialed, 2026-10-02, #748).
      expect(exchange.status).toBe(422);
      expect(text(exchange, "name")).toBe("UNPROCESSABLE_ENTITY");
      expect(issues(exchange)).toContainEqual({
        field: "/purchase_units/@reference_id=='default'/amount/value",
        issue: "DECIMAL_PRECISION",
      });
      expectDebugId(exchange);
    },
    knownDrift: knownDriftFor("create an order with a three-decimal amount"),
  },
  // ── Decimals a currency does not take (#811) ─────────────────────────────
  //
  // HUF, JPY and TWD take no decimals
  // (https://developer.paypal.com/api/rest/reference/currency-codes/), and
  // sandbox refuses three places ending in zero on every other currency with
  // the same issue. Credentialed on 2026-10-02 and 2026-10-09: each answered
  // 422 with this one detail. Refusals, so nothing is left in the account.
  ...(
    [
      [
        "create an order with a decimal JPY amount",
        "JPY",
        "12.3",
        "jpy-decimal",
      ],
      [
        "create an order with a three-decimal JPY amount",
        "JPY",
        "12.345",
        "jpy-three-decimals",
      ],
      [
        "create an order with three USD places ending in zero",
        "USD",
        "12.340",
        "usd-trailing-zero",
      ],
    ] as const
  ).map(([name, currency, value, key]): ScenarioStep => ({
    name,
    request: (context) => ({
      method: "POST",
      path: "/v2/checkout/orders",
      json: {
        intent: "CAPTURE",
        purchase_units: [
          {
            reference_id: "default",
            amount: { currency_code: currency, value },
          },
        ],
      },
      requestId: context.requestId(`order-${key}`),
    }),
    expect: (exchange) => {
      // DECIMALS_NOT_SUPPORTED, never DECIMAL_PRECISION beside it, even
      // for JPY "12.345", which has the three places that rule names.
      expect(exchange.status).toBe(422);
      expect(text(exchange, "name")).toBe("UNPROCESSABLE_ENTITY");
      expect(issues(exchange)).toEqual([
        {
          field: "/purchase_units/@reference_id=='default'/amount/value",
          issue: "DECIMALS_NOT_SUPPORTED",
        },
      ]);
      expectDebugId(exchange);
    },
    knownDrift: knownDriftFor(name),
  })),
  {
    name: "create an order whose item_total has three places ending in zero",
    request: (context) => ({
      method: "POST",
      path: "/v2/checkout/orders",
      json: {
        intent: "CAPTURE",
        purchase_units: [
          {
            reference_id: "default",
            amount: {
              currency_code: "USD",
              value: "12.34",
              breakdown: {
                item_total: { currency_code: "USD", value: "12.340" },
              },
            },
          },
        ],
      },
      requestId: context.requestId("order-item-total-trailing-zero"),
    }),
    expect: (exchange) => {
      // The rule holds on a breakdown part as on the total, and the part
      // still adds up (12.340 is 12.34), so it is the only detail.
      expect(exchange.status).toBe(422);
      expect(issues(exchange)).toEqual([
        {
          field:
            "/purchase_units/@reference_id=='default'/amount/breakdown/item_total/value",
          issue: "DECIMALS_NOT_SUPPORTED",
        },
      ]);
      expectDebugId(exchange);
    },
    knownDrift: knownDriftFor(
      "create an order whose item_total has three places ending in zero",
    ),
  },
  // ── Currency codes sandbox refuses (#763) ────────────────────────────────
  //
  // Credentialed on 2026-10-02 with the contract app's account: a code
  // PayPal does not know is INVALID_CURRENCY_CODE on the code, one it knows
  // and the account does not take is CURRENCY_NOT_SUPPORTED with no field,
  // and a code with no minor unit is DECIMALS_NOT_SUPPORTED even for a
  // value with no decimals. The two steps that pair a code with three
  // decimals measure the order between those rules and the amount rules,
  // which the emulator infers (lib/emulator/order-amount.ts) and no run has
  // compared yet. Refusals, so nothing is left in the account.
  ...(
    [
      [
        "create an order in a currency code PayPal does not know",
        "XYZ",
        "10",
        "currency-unknown",
        "currency_code",
        "INVALID_CURRENCY_CODE",
      ],
      [
        "create an order in a currency the account does not take",
        "INR",
        "10",
        "currency-unsupported",
        null,
        "CURRENCY_NOT_SUPPORTED",
      ],
      [
        "create an order in a currency with no minor unit",
        "XAU",
        "10",
        "currency-no-minor-unit",
        "value",
        "DECIMALS_NOT_SUPPORTED",
      ],
      [
        "create an order in an unknown currency with three decimals",
        "XYZ",
        "12.345",
        "currency-unknown-three-decimals",
        "currency_code",
        "INVALID_CURRENCY_CODE",
      ],
      [
        "create an order in an unsupported currency with three decimals",
        "INR",
        "12.345",
        "currency-unsupported-three-decimals",
        "value",
        "DECIMAL_PRECISION",
      ],
    ] as const
  ).map(([name, currency, value, key, member, issue]): ScenarioStep => ({
    name,
    request: (context) => ({
      method: "POST",
      path: "/v2/checkout/orders",
      json: {
        intent: "CAPTURE",
        purchase_units: [
          {
            reference_id: "default",
            amount: { currency_code: currency, value },
          },
        ],
      },
      requestId: context.requestId(`order-${key}`),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(422);
      expect(text(exchange, "name")).toBe("UNPROCESSABLE_ENTITY");
      expect(issues(exchange)).toEqual([
        {
          field:
            member === null
              ? null
              : `/purchase_units/@reference_id=='default'/amount/${member}`,
          issue,
        },
      ]);
      expectDebugId(exchange);
    },
    // Sandbox echoes `value` on the amount rules' details and the emulator
    // does not (ORDER_AMOUNT_DETAIL_DRIFT); the currency refusals carry
    // theirs, or none, alike.
    ...(member === "value" ? { knownDrift: knownDriftFor(name) } : {}),
  })),
  {
    name: "create an order with a lower-case currency code",
    request: (context) => ({
      method: "POST",
      path: "/v2/checkout/orders",
      json: {
        intent: "CAPTURE",
        purchase_units: [
          {
            reference_id: "default",
            amount: { currency_code: "usd", value: "10.00" },
          },
        ],
      },
      requestId: context.requestId("order-lower-case-currency"),
      headers: REPRESENTATION,
    }),
    expect: (exchange) => {
      // 201, where Subscriptions v1 refuses the same value (#228): sandbox
      // takes the code in either case on Orders v2 and answers it
      // upper-cased (#741, credentialed). The emulator refused it with
      // `/amount/currency_code INVALID_PARAMETER_SYNTAX` until #741.
      expect(exchange.status).toBe(201);
      expect(text(exchange, "status")).toBe("CREATED");
      expect(firstUnitCurrency(exchange)).toBe("USD");
    },
    capture: (exchange, context) => {
      context.set("lowerCaseOrderId", text(exchange, "id"));
    },
  },
  {
    name: "read the lower-case order back",
    request: (context) => ({
      method: "GET",
      path: `/v2/checkout/orders/${context.get("lowerCaseOrderId")}`,
    }),
    expect: (exchange) => {
      // The code is stored upper-cased, not only echoed so by the create.
      expect(exchange.status).toBe(200);
      expect(firstUnitCurrency(exchange)).toBe("USD");
    },
  },
  {
    name: "read an order id PayPal never issued",
    request: () => ({
      method: "GET",
      // Shaped like an order id, and deliberately not one.
      path: "/v2/checkout/orders/1AB23456CD789012E",
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(404);
      expect(text(exchange, "name")).toBe("RESOURCE_NOT_FOUND");
      expect(issues(exchange).map((detail) => detail.issue)).toContain(
        "INVALID_RESOURCE_ID",
      );
      expectDebugId(exchange);
    },
  },
  // ── The PayPal wallet named in payment_source (#838) ─────────────────────
  //
  // PayPal's current Orders v2 flow names the wallet and its return and
  // cancel URLs in `payment_source.paypal.experience_context` rather than
  // the deprecated top-level `application_context`, and the buyer is sent
  // through `payer-action` rather than `approve`. Nothing past the refusal
  // is reachable: capturing needs the buyer approval sandbox cannot give.
  {
    name: "create a CAPTURE order that names payment_source.paypal",
    request: (context) => ({
      method: "POST",
      path: "/v2/checkout/orders",
      json: {
        ...orderBody("CAPTURE"),
        payment_source: { paypal: { experience_context: PAYPAL_EXPERIENCE } },
      },
      requestId: context.requestId("order-paypal-source-create"),
      headers: REPRESENTATION,
    }),
    expect: (exchange) => {
      // 200, not the 201 a create with no payment_source gets: measured
      // 2026-10-08 (#838), on a PayPal-Request-Id this run never sent
      // before, so it is not the idempotent replay's 200.
      expect(exchange.status).toBe(200);
      expect(text(exchange, "status")).toBe("PAYER_ACTION_REQUIRED");
      // Exactly these two: an integration that looks for `approve` on this
      // order finds nothing, on either surface.
      expect(linkRels(exchange).sort()).toEqual(["payer-action", "self"]);
    },
    capture: (exchange, context) => {
      context.set("paypalSourceOrderId", text(exchange, "id"));
    },
  },
  {
    name: "read the payment_source.paypal order back",
    request: (context) => ({
      method: "GET",
      path: `/v2/checkout/orders/${context.get("paypalSourceOrderId")}`,
    }),
    expect: (exchange, context) => {
      expect(exchange.status).toBe(200);
      expect(text(exchange, "id")).toBe(context.get("paypalSourceOrderId"));
      expect(text(exchange, "status")).toBe("PAYER_ACTION_REQUIRED");
    },
  },
  {
    name: "capture the payment_source.paypal order before the buyer acts",
    request: (context) => ({
      method: "POST",
      path: `/v2/checkout/orders/${context.get("paypalSourceOrderId")}/capture`,
      json: {},
      requestId: context.requestId("order-paypal-source-capture"),
    }),
    expect: (exchange) => {
      // ORDER_NOT_APPROVED, not the order's own PAYER_ACTION_REQUIRED: the
      // issue an integration branches on is the one a CREATED order meets
      // (measured 2026-10-08, #838). Only a 3D Secure card is refused with
      // PAYER_ACTION_REQUIRED (lib/emulator/handlers/orders.ts).
      expect(exchange.status).toBe(422);
      expect(text(exchange, "name")).toBe("UNPROCESSABLE_ENTITY");
      expect(issues(exchange).map((detail) => detail.issue)).toContain(
        "ORDER_NOT_APPROVED",
      );
      expectDebugId(exchange);
    },
  },
  // ── The money path a card reaches without a buyer (#624) ─────────────────
  //
  // Sandbox captures a CAPTURE order that names a card in its create call
  // and answers `201 COMPLETED` with the capture inside, so no approval leg
  // is needed. Measured on 2026-10-01 against the contract app. Everything
  // after the create hangs off its capture: the capture read, a tracker on
  // the order, and a full refund with the refusal of a second one.
  {
    name: "create a CAPTURE order paid with a card",
    request: (context) => ({
      method: "POST",
      path: "/v2/checkout/orders",
      json: {
        ...orderBody("CAPTURE"),
        payment_source: { card: CONTRACT_CARD },
      },
      requestId: context.requestId("order-card-capture-create"),
      headers: REPRESENTATION,
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(201);
      // The order is COMPLETED and so is the capture inside it. An
      // integration that reads only the order status ships goods for a
      // declined card, so the capture's own status is what it branches on.
      expect(text(exchange, "status")).toBe("COMPLETED");
      const capture = firstInUnit(exchange, "payments", "captures");
      expect(capture.status).toBe("COMPLETED");
      // Every later step addresses the capture by this id, so its absence
      // fails here, with the response printed, rather than in `capture`.
      expect(idOf(capture, "captures[0]")).not.toBe("");
      expect(linkRels(exchange)).toContain("self");
      expect(linkRels(exchange)).not.toContain("approve");
    },
    capture: (exchange, context) => {
      context.set("cardOrderId", text(exchange, "id"));
      const captureId = idOf(
        firstInUnit(exchange, "payments", "captures"),
        "captures[0]",
      );
      context.set("cardCaptureId", captureId);
      // A run that stops before the refund step leaves a captured order
      // behind, so refund it on the way out. After the step's own refund
      // this answers 422 CAPTURE_FULLY_REFUNDED, the normal outcome.
      context.cleanup.push({
        description: "refund the card capture",
        request: {
          method: "POST",
          path: `/v2/payments/captures/${captureId}/refund`,
          json: {},
          requestId: context.requestId("cleanup-card-refund"),
        },
        tolerate: [422],
      });
    },
    knownDrift: knownDriftFor("create a CAPTURE order paid with a card"),
  },
  {
    name: "read the card order back",
    request: (context) => ({
      method: "GET",
      path: `/v2/checkout/orders/${context.get("cardOrderId")}`,
    }),
    expect: (exchange, context) => {
      expect(exchange.status).toBe(200);
      expect(text(exchange, "status")).toBe("COMPLETED");
      expect(firstInUnit(exchange, "payments", "captures").id).toBe(
        context.get("cardCaptureId"),
      );
    },
    knownDrift: knownDriftFor("read the card order back"),
  },
  {
    name: "capture an order the card has already paid for",
    request: (context) => ({
      method: "POST",
      path: `/v2/checkout/orders/${context.get("cardOrderId")}/capture`,
      json: {},
      requestId: context.requestId("order-card-capture-again"),
    }),
    expect: (exchange) => {
      // The refusal an integration meets when it treats a card create like
      // the wallet flow and captures again: the money already moved.
      expect(exchange.status).toBe(422);
      expect(text(exchange, "name")).toBe("UNPROCESSABLE_ENTITY");
      expect(issues(exchange).map((detail) => detail.issue)).toContain(
        "ORDER_ALREADY_CAPTURED",
      );
      expectDebugId(exchange);
    },
  },
  {
    name: "read the capture",
    request: (context) => ({
      method: "GET",
      path: `/v2/payments/captures/${context.get("cardCaptureId")}`,
    }),
    expect: (exchange, context) => {
      expect(exchange.status).toBe(200);
      expect(text(exchange, "id")).toBe(context.get("cardCaptureId"));
      expect(text(exchange, "status")).toBe("COMPLETED");
      // The link a refund follows.
      expect(linkRels(exchange)).toContain("refund");
    },
  },
  {
    name: "add a tracker to the captured order",
    request: (context) => ({
      method: "POST",
      path: `/v2/checkout/orders/${context.get("cardOrderId")}/track`,
      json: {
        capture_id: context.get("cardCaptureId"),
        tracking_number: `SAMPLE${context.runId.toUpperCase()}`,
        carrier: "FEDEX",
      },
      requestId: context.requestId("order-card-track"),
    }),
    expect: (exchange, context) => {
      expect(exchange.status).toBe(201);
      expect(text(exchange, "id")).toBe(context.get("cardOrderId"));
      // The tracker's id is what its own PATCH addresses, so the order the
      // track call answers with has to carry it.
      const tracker = firstInUnit(exchange, "shipping", "trackers");
      expect(idOf(tracker, "trackers[0]")).not.toBe("");
      expect(tracker.status).toBe("SHIPPED");
    },
    capture: (exchange, context) => {
      context.set(
        "cardTrackerId",
        idOf(firstInUnit(exchange, "shipping", "trackers"), "trackers[0]"),
      );
    },
    knownDrift: knownDriftFor("add a tracker to the captured order"),
  },
  {
    name: "patch the tracker's notify_payer",
    request: (context) => ({
      method: "PATCH",
      path:
        `/v2/checkout/orders/${context.get("cardOrderId")}/trackers/` +
        context.get("cardTrackerId"),
      json: [{ op: "replace", path: "/notify_payer", value: true }],
      requestId: context.requestId("order-card-tracker-notify"),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(204);
      expect(exchange.body).toBeNull();
    },
  },
  // The two refusals #623 measured by hand, between the notify_payer patch
  // and the cancel because the tracker is still SHIPPED here: a cancelled
  // tracker answers 422 CANNOT_PATCH_CANCELLED_TRACKER ahead of either.
  {
    name: "patch the tracker's carrier, a path outside the three",
    request: (context) => ({
      method: "PATCH",
      path:
        `/v2/checkout/orders/${context.get("cardOrderId")}/trackers/` +
        context.get("cardTrackerId"),
      json: [{ op: "replace", path: "/carrier", value: "DHL" }],
      requestId: context.requestId("order-card-tracker-carrier"),
    }),
    expect: (exchange) => {
      // A tracker patch addresses `/status`, `/items` and `/notify_payer`
      // alone. Anything else is a 422 that names the FIELD without its
      // index (#623), the order patch's shape for a path it will not
      // patch, not one more 400 detail at `/0/path`.
      expect(exchange.status).toBe(422);
      expect(text(exchange, "name")).toBe("UNPROCESSABLE_ENTITY");
      expect(issues(exchange)).toContainEqual({
        field: "path",
        issue: "NOT_PATCHABLE",
      });
      // Sandbox echoes the refused path as the detail's `value` (#819).
      const details = object(exchange).details as Array<{ value?: unknown }>;
      expect(details[0]?.value).toBe("/carrier");
      expectDebugId(exchange);
    },
  },
  {
    name: "patch the tracker's status to SHIPPED",
    request: (context) => ({
      method: "PATCH",
      path:
        `/v2/checkout/orders/${context.get("cardOrderId")}/trackers/` +
        context.get("cardTrackerId"),
      json: [{ op: "replace", path: "/status", value: "SHIPPED" }],
      requestId: context.requestId("order-card-tracker-shipped"),
    }),
    expect: (exchange) => {
      // CANCELLED is the one status a patch may set. Anything else is a 400
      // at the tracker's own `/status`, not at the member's `/0/value`
      // (#623).
      expect(exchange.status).toBe(400);
      expect(text(exchange, "name")).toBe("INVALID_REQUEST");
      expect(issues(exchange)).toContainEqual({
        field: "/status",
        issue: "INVALID_PARAMETER_VALUE",
      });
      expectDebugId(exchange);
    },
  },
  {
    name: "cancel the tracker",
    request: (context) => ({
      method: "PATCH",
      path:
        `/v2/checkout/orders/${context.get("cardOrderId")}/trackers/` +
        context.get("cardTrackerId"),
      json: [{ op: "replace", path: "/status", value: "CANCELLED" }],
      requestId: context.requestId("order-card-tracker-cancel"),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(204);
      expect(exchange.body).toBeNull();
    },
  },
  // ── Decimals a refund's currency does not take (#912) ────────────────────
  //
  // The refund amount's own currency decides its decimals, before the
  // currency check: on the USD card capture sandbox answered JPY "10.5"
  // DECIMALS_NOT_SUPPORTED, not REFUND_CAPTURE_CURRENCY_MISMATCH. And
  // Orders v2's other DECIMALS_NOT_SUPPORTED rule, three places ending in
  // zero, does not hold on this route: USD "10.000" answered
  // DECIMAL_PRECISION. Credentialed on 2026-10-09. Refusals, so the capture
  // is untouched for the full refund below.
  ...(
    [
      [
        "refund a JPY amount with decimals on the USD capture",
        "JPY",
        "10.5",
        "DECIMALS_NOT_SUPPORTED",
        "order-card-refund-jpy-decimal",
      ],
      [
        "refund three USD places ending in zero",
        "USD",
        "10.000",
        "DECIMAL_PRECISION",
        "order-card-refund-usd-trailing-zero",
      ],
    ] as const
  ).map(([name, currency, value, issue, key]): ScenarioStep => ({
    name,
    request: (context) => ({
      method: "POST",
      path: `/v2/payments/captures/${context.get("cardCaptureId")}/refund`,
      json: { amount: { currency_code: currency, value } },
      requestId: context.requestId(key),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(422);
      expect(text(exchange, "name")).toBe("UNPROCESSABLE_ENTITY");
      expect(issues(exchange)).toEqual([{ field: "/amount/value", issue }]);
      expectDebugId(exchange);
    },
  })),
  {
    // The refund's minimal default (#847): id, status and links. A part, so
    // the step below still has a remainder to refund and ends the capture
    // fully refunded, as it always has.
    name: "refund part of the capture with no Prefer header",
    request: (context) => ({
      method: "POST",
      path: `/v2/payments/captures/${context.get("cardCaptureId")}/refund`,
      json: { amount: { currency_code: "USD", value: "1.00" } },
      requestId: context.requestId("order-card-refund-part"),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(201);
      expect(topKeys(exchange)).toEqual(["id", "links", "status"]);
      expect(text(exchange, "status")).toBe("COMPLETED");
    },
  },
  {
    name: "refund the capture in full",
    request: (context) => ({
      method: "POST",
      path: `/v2/payments/captures/${context.get("cardCaptureId")}/refund`,
      // No amount: what is left after the part above, so the capture ends
      // fully refunded.
      json: {},
      requestId: context.requestId("order-card-refund"),
      headers: REPRESENTATION,
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(201);
      expect(text(exchange, "id")).not.toBe("");
      expect(text(exchange, "status")).toBe("COMPLETED");
    },
    capture: (exchange, context) => {
      context.set("cardRefundId", text(exchange, "id"));
    },
  },
  {
    name: "read the refund",
    request: (context) => ({
      method: "GET",
      path: `/v2/payments/refunds/${context.get("cardRefundId")}`,
    }),
    expect: (exchange, context) => {
      expect(exchange.status).toBe(200);
      expect(text(exchange, "id")).toBe(context.get("cardRefundId"));
      expect(text(exchange, "status")).toBe("COMPLETED");
    },
  },
  {
    name: "refund a capture that is already fully refunded",
    request: (context) => ({
      method: "POST",
      path: `/v2/payments/captures/${context.get("cardCaptureId")}/refund`,
      json: {},
      // A request id of its own: reusing the refund's would replay that
      // 201 rather than ask again.
      requestId: context.requestId("order-card-refund-again"),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(422);
      expect(text(exchange, "name")).toBe("UNPROCESSABLE_ENTITY");
      expect(issues(exchange).map((detail) => detail.issue)).toContain(
        "CAPTURE_FULLY_REFUNDED",
      );
      expectDebugId(exchange);
    },
  },
  // ── The authorization path a card reaches without a buyer (#691) ─────────
  //
  // Sandbox authorizes an AUTHORIZE order that names a card in its create
  // call, the way it captures a CAPTURE one, and refuses a later
  // `/authorize` with ORDER_ALREADY_AUTHORIZED (measured 2026-10-01 for
  // #624 and 2026-10-02 for #691). PayPal's card testing page tells an
  // integration to make that refused call ("Authorize payment", steps 1
  // and 2), which is why the refusal is a step. One authorization is read
  // and captured; a second is voided, because a captured one cannot be.
  cardAuthorizeCreate(
    "create an AUTHORIZE order paid with a card",
    "cardAuthOrderId",
    "cardAuthorizationId",
  ),
  {
    name: "authorize an order the card has already authorized",
    request: (context) => ({
      method: "POST",
      path: `/v2/checkout/orders/${context.get("cardAuthOrderId")}/authorize`,
      json: {},
      requestId: context.requestId("order-card-authorize-again"),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(422);
      expect(text(exchange, "name")).toBe("UNPROCESSABLE_ENTITY");
      expect(issues(exchange).map((detail) => detail.issue)).toContain(
        "ORDER_ALREADY_AUTHORIZED",
      );
      expectDebugId(exchange);
    },
  },
  {
    name: "read the authorization",
    request: (context) => ({
      method: "GET",
      path: `/v2/payments/authorizations/${context.get("cardAuthorizationId")}`,
    }),
    expect: (exchange, context) => {
      expect(exchange.status).toBe(200);
      expect(text(exchange, "id")).toBe(context.get("cardAuthorizationId"));
      expect(text(exchange, "status")).toBe("CREATED");
      // The two links the rest of the flow follows.
      expect(linkRels(exchange)).toContain("capture");
      expect(linkRels(exchange)).toContain("void");
    },
    knownDrift: knownDriftFor("read the authorization"),
  },
  {
    name: "capture the authorization",
    request: (context) => ({
      method: "POST",
      path: `/v2/payments/authorizations/${context.get("cardAuthorizationId")}/capture`,
      json: {},
      requestId: context.requestId("order-card-authorization-capture"),
      // No Prefer (#847): this route's minimal default is id, status and
      // links. The two captures in parts below ask for the representation
      // and compare the capture in full.
    }),
    expect: (exchange, context) => {
      expect(exchange.status).toBe(201);
      expect(topKeys(exchange)).toEqual(["id", "links", "status"]);
      expect(text(exchange, "status")).toBe("COMPLETED");
      expect(linkRels(exchange)).toContain("refund");
      // The drift diff reads a link's rel and method, not its href, so the
      // parent is asserted here: the authorization, not the order (#916).
      expect(upHref(exchange)).toMatch(
        new RegExp(
          `/v2/payments/authorizations/${context.get("cardAuthorizationId")}$`,
        ),
      );
    },
    capture: (exchange, context) => {
      const captureId = text(exchange, "id");
      context.set("cardAuthorizationCaptureId", captureId);
      // The authorization capture moved sandbox money, so the run gives it
      // back on the way out, as it does the card capture above.
      context.cleanup.push({
        description: "refund the authorization capture",
        request: {
          method: "POST",
          path: `/v2/payments/captures/${captureId}/refund`,
          json: {},
          requestId: context.requestId("cleanup-authorization-refund"),
        },
        tolerate: [422],
      });
    },
  },
  // An authorization's capture read on its own, and the authorization once
  // that capture closed it (#916, #917). Measured by hand on 2026-10-29
  // before these steps existed: the capture links `up` to its authorization
  // and names it in `related_ids` beside the order, and the CAPTURED
  // authorization still offers `capture` and `void`.
  {
    name: "read the authorization's capture",
    request: (context) => ({
      method: "GET",
      path: `/v2/payments/captures/${context.get("cardAuthorizationCaptureId")}`,
    }),
    expect: (exchange, context) => {
      expect(exchange.status).toBe(200);
      expect(text(exchange, "status")).toBe("COMPLETED");
      expect(upHref(exchange)).toMatch(
        new RegExp(
          `/v2/payments/authorizations/${context.get("cardAuthorizationId")}$`,
        ),
      );
      expect(relatedIds(exchange)).toEqual({
        order_id: context.get("cardAuthOrderId"),
        authorization_id: context.get("cardAuthorizationId"),
      });
    },
    knownDrift: knownDriftFor("read the authorization's capture"),
  },
  {
    name: "read a captured authorization",
    request: (context) => ({
      method: "GET",
      path: `/v2/payments/authorizations/${context.get("cardAuthorizationId")}`,
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(200);
      expect(text(exchange, "status")).toBe("CAPTURED");
      // Closed, and both calls still offered; following either is refused.
      expect(linkRels(exchange)).toContain("capture");
      expect(linkRels(exchange)).toContain("void");
    },
    knownDrift: knownDriftFor("read a captured authorization"),
  },
  // ── An authorization captured in parts (#848) ───────────────────────────
  //
  // PayPal captures the amount sent and keeps the authorization open while
  // `final_capture` is false, up to its 115% overage limit: 11.50 on this
  // 10.00 authorization. A first 4.00 leaves it PARTIALLY_CAPTURED; the
  // wrong currency and a total of 11.51 are refused; a final 6.00 closes it
  // under a capture id of its own, and nothing captures after that.
  cardAuthorizeCreate(
    "create an AUTHORIZE order paid with a card, to capture in parts",
    "cardPartsOrderId",
    "cardPartsAuthorizationId",
  ),
  {
    name: "capture part of the authorization",
    request: (context) => ({
      method: "POST",
      path: `/v2/payments/authorizations/${context.get("cardPartsAuthorizationId")}/capture`,
      json: {
        amount: { currency_code: "USD", value: "4.00" },
        final_capture: false,
      },
      requestId: context.requestId("order-card-authorization-capture-part"),
      headers: REPRESENTATION,
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(201);
      expect(text(exchange, "status")).toBe("COMPLETED");
      expect(object(exchange).amount).toEqual({
        currency_code: "USD",
        value: "4.00",
      });
      expect(object(exchange).final_capture).toBe(false);
    },
    capture: (exchange, context) => {
      const captureId = text(exchange, "id");
      context.set("cardFirstPartCaptureId", captureId);
      context.cleanup.push({
        description: "refund the first part of the authorization",
        request: {
          method: "POST",
          path: `/v2/payments/captures/${captureId}/refund`,
          json: {},
          requestId: context.requestId("cleanup-authorization-part-refund"),
        },
        tolerate: [422],
      });
    },
    knownDrift: knownDriftFor("capture part of the authorization"),
  },
  {
    name: "read a partially captured authorization",
    request: (context) => ({
      method: "GET",
      path: `/v2/payments/authorizations/${context.get("cardPartsAuthorizationId")}`,
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(200);
      expect(text(exchange, "status")).toBe("PARTIALLY_CAPTURED");
      // Still open: the next capture and the void are both offered.
      expect(linkRels(exchange)).toContain("capture");
      expect(linkRels(exchange)).toContain("void");
    },
    knownDrift: knownDriftFor("read a partially captured authorization"),
  },
  {
    name: "capture the authorization in another currency",
    request: (context) => ({
      method: "POST",
      path: `/v2/payments/authorizations/${context.get("cardPartsAuthorizationId")}/capture`,
      json: { amount: { currency_code: "EUR", value: "1.00" } },
      requestId: context.requestId("order-card-authorization-capture-eur"),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(422);
      expect(text(exchange, "name")).toBe("UNPROCESSABLE_ENTITY");
      expect(issues(exchange).map((detail) => detail.issue)).toEqual([
        "AUTH_CAPTURE_CURRENCY_MISMATCH",
      ]);
      expectDebugId(exchange);
    },
  },
  {
    name: "capture past the authorization's overage limit",
    request: (context) => ({
      method: "POST",
      path: `/v2/payments/authorizations/${context.get("cardPartsAuthorizationId")}/capture`,
      // 4.00 + 7.51 = 11.51, one cent over 115% of 10.00.
      json: { amount: { currency_code: "USD", value: "7.51" } },
      requestId: context.requestId("order-card-authorization-capture-over"),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(422);
      expect(text(exchange, "name")).toBe("UNPROCESSABLE_ENTITY");
      expect(issues(exchange).map((detail) => detail.issue)).toEqual([
        "MAX_CAPTURE_AMOUNT_EXCEEDED",
      ]);
      expectDebugId(exchange);
    },
  },
  {
    name: "capture the rest of the authorization as the final capture",
    request: (context) => ({
      method: "POST",
      path: `/v2/payments/authorizations/${context.get("cardPartsAuthorizationId")}/capture`,
      json: {
        amount: { currency_code: "USD", value: "6.00" },
        final_capture: true,
      },
      requestId: context.requestId("order-card-authorization-capture-final"),
      headers: REPRESENTATION,
    }),
    expect: (exchange, context) => {
      expect(exchange.status).toBe(201);
      expect(text(exchange, "status")).toBe("COMPLETED");
      expect(object(exchange).amount).toEqual({
        currency_code: "USD",
        value: "6.00",
      });
      expect(object(exchange).final_capture).toBe(true);
      // A capture of its own, not the first one again.
      expect(text(exchange, "id")).not.toBe(
        context.get("cardFirstPartCaptureId"),
      );
    },
    capture: (exchange, context) => {
      const captureId = text(exchange, "id");
      context.cleanup.push({
        description: "refund the final part of the authorization",
        request: {
          method: "POST",
          path: `/v2/payments/captures/${captureId}/refund`,
          json: {},
          requestId: context.requestId("cleanup-authorization-final-refund"),
        },
        tolerate: [422],
      });
    },
    knownDrift: knownDriftFor(
      "capture the rest of the authorization as the final capture",
    ),
  },
  {
    name: "capture an authorization after its final capture",
    request: (context) => ({
      method: "POST",
      path: `/v2/payments/authorizations/${context.get("cardPartsAuthorizationId")}/capture`,
      json: { amount: { currency_code: "USD", value: "1.00" } },
      requestId: context.requestId("order-card-authorization-capture-after"),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(422);
      expect(text(exchange, "name")).toBe("UNPROCESSABLE_ENTITY");
      expect(issues(exchange).map((detail) => detail.issue)).toEqual([
        "AUTHORIZATION_ALREADY_CAPTURED",
      ]);
      expectDebugId(exchange);
    },
  },
  cardAuthorizeCreate(
    "create a second AUTHORIZE order paid with a card, to void",
    "cardVoidOrderId",
    "cardVoidAuthorizationId",
  ),
  {
    name: "void the authorization",
    request: (context) => ({
      method: "POST",
      path: `/v2/payments/authorizations/${context.get("cardVoidAuthorizationId")}/void`,
      requestId: context.requestId("order-card-authorization-void"),
    }),
    expect: (exchange) => {
      // 204 with no body unless the request asks for the representation.
      expect(exchange.status).toBe(204);
      expect(exchange.body).toBeNull();
    },
  },
  {
    // The void's 204 leaves this read (#917): sandbox's VOIDED
    // authorization keeps `capture` and `void`, as the CAPTURED one does.
    name: "read a voided authorization",
    request: (context) => ({
      method: "GET",
      path: `/v2/payments/authorizations/${context.get("cardVoidAuthorizationId")}`,
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(200);
      expect(text(exchange, "status")).toBe("VOIDED");
      expect(linkRels(exchange)).toContain("capture");
      expect(linkRels(exchange)).toContain("void");
    },
    knownDrift: knownDriftFor("read a voided authorization"),
  },
  // The void's representation, and a card create's minimal default (#847).
  // The create sends no Prefer, so it answers the order cut to its id,
  // status, payment source, links and units, each unit to its reference and
  // its payments; the void asks for the representation, which is the VOIDED
  // authorization where the default above is a 204.
  cardAuthorizeCreate(
    "create an AUTHORIZE order paid with a card with no Prefer header, to void",
    "cardMinimalOrderId",
    "cardMinimalAuthorizationId",
    "minimal",
  ),
  {
    name: "void an authorization asking for the representation",
    request: (context) => ({
      method: "POST",
      path: `/v2/payments/authorizations/${context.get("cardMinimalAuthorizationId")}/void`,
      requestId: context.requestId("order-card-authorization-void-full"),
      headers: REPRESENTATION,
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(200);
      expect(text(exchange, "status")).toBe("VOIDED");
      expect(linkRels(exchange)).toEqual(["self"]);
    },
    knownDrift: knownDriftFor(
      "void an authorization asking for the representation",
    ),
  },
  // ── Currency codes on money #763 did not measure (#1005) ─────────────────
  //
  // #763 measured a unit's own amount.currency_code on create. These steps
  // send the same three codes (`us1`, which is not letters, `XYZ`, which
  // PayPal does not know, and `INR`, which the contract app's account does
  // not take) to the four places no run has compared: a breakdown part, an
  // item's unit_amount, an item's tax, and a PATCH that replaces the amount.
  // The emulator's answers are in the compatibility matrix as not measured,
  // and the drift diff of the first credentialed run is the measurement: a
  // step whose status, error name, details (field and issue) and links all
  // agree has the same rule on both surfaces, and every difference fails the
  // step with both bodies printed.
  //
  // A step can fail on `keyPaths` alone and still agree on the rule. The six
  // steps the emulator answers MULTI_CURRENCY_ORDER (XYZ and INR on
  // item_total, unit_amount or tax) will: that detail carries `location` and
  // no `value`, the reverse of what sandbox sent on every Orders v2 amount
  // 422 measured so far. If sandbox agrees on the rule, the follow-up on
  // #1005 adds those steps to the ORDER_AMOUNT_DETAIL_DRIFT list in
  // lib/emulator/known-drift.ts.
  //
  // So `expect` asserts only what both surfaces must share whatever sandbox
  // answers, a machine-readable 4xx refusal, and not the emulator's exact
  // answer: a sandbox `expect` failure stops every later sandbox step in the
  // scenario, and a drift failure stops nothing. They are the last steps for
  // the same reason: if sandbox answers one with a 2xx or a 5xx, the steps
  // it skips are only these. Refusals, so nothing is left in the account
  // but the CREATED order the PATCH steps send to, which expires unapproved.
  ...unmeasuredCurrencySteps(),
];

/**
 * The #1005 steps: each code on a breakdown part, on an item's unit_amount
 * and on an item's tax, beside a unit amount in USD, then a CREATED order
 * whose amount each code replaces. See the comment where `orderSteps`
 * spreads them.
 */
function unmeasuredCurrencySteps(): ScenarioStep[] {
  // Inside the function: `orderSteps` calls it while the module is still
  // evaluating, before a `const` declared below `orderSteps` exists.
  const codes = [
    ["us1", "malformed"],
    ["XYZ", "unknown"],
    ["INR", "unsupported"],
  ] as const;
  const refused = (exchange: ContractExchange): void => {
    expectRefusal(exchange);
    expectDebugId(exchange);
  };
  const creates = (
    [
      [
        "item_total",
        "item-total",
        (code: string): Record<string, unknown> => ({
          amount: {
            currency_code: "USD",
            value: "10.00",
            breakdown: { item_total: { currency_code: code, value: "10.00" } },
          },
        }),
      ],
      [
        "item unit_amount",
        "item-unit-amount",
        (code: string): Record<string, unknown> => ({
          amount: {
            currency_code: "USD",
            value: "10.00",
            breakdown: { item_total: { currency_code: "USD", value: "10.00" } },
          },
          items: [
            {
              name: "Contract item",
              quantity: "1",
              unit_amount: { currency_code: code, value: "10.00" },
            },
          ],
        }),
      ],
      [
        "item tax",
        "item-tax",
        (code: string): Record<string, unknown> => ({
          amount: {
            currency_code: "USD",
            value: "11.00",
            breakdown: {
              item_total: { currency_code: "USD", value: "10.00" },
              tax_total: { currency_code: "USD", value: "1.00" },
            },
          },
          items: [
            {
              name: "Contract item",
              quantity: "1",
              unit_amount: { currency_code: "USD", value: "10.00" },
              tax: { currency_code: code, value: "1.00" },
            },
          ],
        }),
      ],
    ] as const
  ).flatMap(([where, whereKey, unit]) =>
    codes.map(([code, key]): ScenarioStep => ({
      name: `create an order whose ${where} currency is ${code}`,
      request: (context) => ({
        method: "POST",
        path: "/v2/checkout/orders",
        json: {
          intent: "CAPTURE",
          purchase_units: [{ reference_id: "default", ...unit(code) }],
        },
        requestId: context.requestId(`order-${whereKey}-currency-${key}`),
      }),
      expect: refused,
    })),
  );
  const patches = codes.map(([code, key]): ScenarioStep => ({
    name: `patch an order's amount to currency ${code}`,
    request: (context) => ({
      method: "PATCH",
      path: `/v2/checkout/orders/${context.get("currencyPatchOrderId")}`,
      json: [
        {
          op: "replace",
          path: "/purchase_units/@reference_id=='default'/amount",
          value: { currency_code: code, value: "10.00" },
        },
      ],
      requestId: context.requestId(`order-patch-currency-${key}`),
    }),
    expect: refused,
  }));
  return [
    ...creates,
    {
      // Its own order, so a PATCH sandbox takes changes no order another
      // step reads.
      name: "create an order to patch with unmeasured currency codes",
      request: (context) => ({
        method: "POST",
        path: "/v2/checkout/orders",
        json: orderBody("CAPTURE"),
        requestId: context.requestId("order-currency-patch-create"),
      }),
      expect: (exchange) => {
        expect(exchange.status).toBe(201);
        expect(text(exchange, "status")).toBe("CREATED");
      },
      capture: (exchange, context) => {
        context.set("currencyPatchOrderId", text(exchange, "id"));
      },
    },
    ...patches,
  ];
}

/**
 * A card AUTHORIZE create, which sandbox authorizes in the call: `201
 * COMPLETED`, order links reduced to `self`, and the authorization CREATED
 * inside the purchase unit. Four steps send it: one for the authorization
 * that is captured whole, one for the one captured in parts and two for
 * authorizations that are voided, so each `context` key names which.
 * `shape` says whether it asks for the representation or takes the minimal
 * default (#847); the assertions hold for both, because a minimal order
 * money moved on keeps its payments.
 */
function cardAuthorizeCreate(
  name: string,
  orderKey: string,
  authorizationKey: string,
  shape: "representation" | "minimal" = "representation",
): ScenarioStep {
  return {
    name,
    request: (context) => ({
      method: "POST",
      path: "/v2/checkout/orders",
      json: {
        ...orderBody("AUTHORIZE"),
        payment_source: { card: CONTRACT_CARD },
      },
      requestId: context.requestId(`${orderKey}-create`),
      ...(shape === "representation" ? { headers: REPRESENTATION } : {}),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(201);
      // The order is COMPLETED and the authorization inside it CREATED: the
      // authorization's own status is what an integration branches on,
      // because a denied card answers COMPLETED at the order level too.
      expect(text(exchange, "status")).toBe("COMPLETED");
      const authorization = firstInUnit(exchange, "payments", "authorizations");
      expect(authorization.status).toBe("CREATED");
      expect(idOf(authorization, "authorizations[0]")).not.toBe("");
      expect(linkRels(exchange)).toEqual(["self"]);
    },
    capture: (exchange, context) => {
      context.set(orderKey, text(exchange, "id"));
      const authorizationId = idOf(
        firstInUnit(exchange, "payments", "authorizations"),
        "authorizations[0]",
      );
      context.set(authorizationKey, authorizationId);
      // An authorization the run never captured or voided holds sandbox
      // funds for 29 days, so void it on the way out. Once the step has
      // captured or voided it this answers 422, the normal outcome.
      context.cleanup.push({
        description: `void ${authorizationKey}`,
        request: {
          method: "POST",
          path: `/v2/payments/authorizations/${authorizationId}/void`,
          requestId: context.requestId(`cleanup-${authorizationKey}-void`),
        },
        tolerate: [422],
      });
    },
    knownDrift: knownDriftFor(name),
  };
}

export const ordersScenario: Scenario = {
  name: "Orders v2",
  steps: orderSteps,
};

// ─── Catalog, plans, subscriptions ───────────────────────────────────────────
//
// One scenario, because the resources depend on each other: a plan needs a
// product, and a subscription needs an ACTIVE plan. Splitting them would mean
// creating a second product and a second plan per run — twice the residue in
// the sandbox account for the same coverage.

const billingSteps: ScenarioStep[] = [
  {
    name: "create a product",
    request: (context) => ({
      method: "POST",
      path: "/v1/catalogs/products",
      json: {
        name: context.name("product"),
        description: "PayPal Emulator sandbox contract suite",
        type: "SERVICE",
        category: "SOFTWARE",
      },
      requestId: context.requestId("product-create"),
      headers: REPRESENTATION,
    }),
    expect: (exchange, context) => {
      expect(exchange.status).toBe(201);
      expect(text(exchange, "id")).not.toBe("");
      expect(text(exchange, "name")).toBe(context.name("product"));
    },
    capture: (exchange, context) => {
      // Products cannot be deleted through PayPal's API — there is no DELETE
      // on /v1/catalogs/products/{id} — so there is no cleanup task to
      // register. The name prefix is the handle a human has; CONTRIBUTING.md
      // documents the residue.
      context.set("productId", text(exchange, "id"));
    },
  },
  {
    name: "create a product with no name",
    request: (context) => ({
      method: "POST",
      path: "/v1/catalogs/products",
      json: { type: "SERVICE" },
      requestId: context.requestId("product-missing-name"),
    }),
    // The emulator answers 422 INVALID_PARAMETER_VALUE here
    // (lib/emulator/handlers/plans.ts), PayPal a 400 with a field-attributed
    // issue. Asserted as a refusal; the diff carries the difference.
    expect: expectRefusal,
  },
  {
    name: "create a product with a number for its name",
    request: (context) => ({
      method: "POST",
      path: "/v1/catalogs/products",
      // Sandbox takes a JSON number or boolean where the document says
      // string and keeps its text: `description: 123` was a 201 that stored
      // and read back `"123"` (#313, credentialed). A `type` outside its
      // enum keeps this step a refusal, so a run leaves no product behind:
      // Catalog Products v1 has no DELETE, and a numeric name cannot carry
      // the `emulator-contract` prefix. The refusal names `/type` alone on
      // both surfaces, which is the measurement: neither scalar is a
      // syntax error.
      json: { name: 313, description: true, type: "PAYPAL_EMULATOR_CONTRACT" },
      requestId: context.requestId("product-number-name"),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(400);
      expect(issues(exchange)).toEqual([
        { field: "/type", issue: "INVALID_PARAMETER_VALUE" },
      ]);
      expectDebugId(exchange);
    },
  },
  {
    name: "create a product with an array for its name",
    request: (context) => ({
      method: "POST",
      path: "/v1/catalogs/products",
      // The other direction from the step above: an array where the
      // document says string fails PayPal's deserializer, which answers
      // `/name MALFORMED_REQUEST_JSON` alone, with no `value` and
      // `links: []` (#662, credentialed). The `type` outside its enum is
      // the second mistake that answer hides, and it keeps the step a
      // refusal if the deserializer ever lets the array through, so a run
      // leaves no product behind either way.
      json: { name: [], type: "PAYPAL_EMULATOR_CONTRACT" },
      requestId: context.requestId("product-array-name"),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(400);
      expect(issues(exchange)).toEqual([
        { field: "/name", issue: "MALFORMED_REQUEST_JSON" },
      ]);
      expectDebugId(exchange);
    },
  },
  {
    name: "create a plan",
    request: (context) => ({
      method: "POST",
      path: "/v1/billing/plans",
      json: {
        product_id: context.get("productId"),
        name: context.name("plan"),
        description: "PayPal Emulator sandbox contract suite",
        status: "ACTIVE",
        billing_cycles: [
          {
            frequency: { interval_unit: "MONTH", interval_count: 1 },
            tenure_type: "REGULAR",
            sequence: 1,
            total_cycles: 0,
            pricing_scheme: {
              fixed_price: { value: "10.00", currency_code: "USD" },
            },
          },
        ],
        payment_preferences: {
          auto_bill_outstanding: true,
          setup_fee_failure_action: "CONTINUE",
          payment_failure_threshold: 3,
        },
      },
      requestId: context.requestId("plan-create"),
      headers: REPRESENTATION,
    }),
    expect: (exchange, context) => {
      expect(exchange.status).toBe(201);
      expect(text(exchange, "id")).not.toBe("");
      expect(text(exchange, "product_id")).toBe(context.get("productId"));
      expect(text(exchange, "status")).toBe("ACTIVE");
    },
    capture: (exchange, context) => {
      const planId = text(exchange, "id");
      context.set("planId", planId);
      // A plan cannot be deleted, only deactivated — that is the whole
      // cleanup PayPal offers, and it is enough to stop it being subscribed
      // to again.
      context.cleanup.push({
        description: `deactivate plan ${planId}`,
        request: {
          method: "POST",
          path: `/v1/billing/plans/${planId}/deactivate`,
          json: {},
        },
      });
    },
  },
  {
    name: "create a plan with no billing_cycles",
    request: (context) => ({
      method: "POST",
      path: "/v1/billing/plans",
      json: {
        product_id: context.get("productId"),
        name: context.name("bad-plan"),
        payment_preferences: { auto_bill_outstanding: true },
      },
      requestId: context.requestId("plan-missing-cycles"),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(400);
      // Sandbox and the emulator BOTH answer `INVALID_REQUEST` here, and
      // this comment used to claim Subscriptions v1 answers
      // VALIDATION_ERROR. It is measured, not deduced from a green run: PR
      // #219's run-two comment PRINTS the `formatDrift` output for this very
      // step, and the diff lists exactly one entry — `keyPaths`, for the
      // link's `method` vs `encType`. `formatDrift` iterates EVERY entry and
      // `driftEntries` compared `error.name` exactly at that commit, so the
      // absence of an `error.name` row is sandbox's `name` equalling the
      // emulator's. Run three's 31/31 confirms it again. VALIDATION_ERROR is
      // Disputes v1's (see lib/emulator/openapi/specs/README.md), not every
      // v1 family's. The field and the issue are still the contract.
      expect(issues(exchange)).toContainEqual({
        field: "/billing_cycles",
        issue: "MISSING_REQUIRED_PARAMETER",
      });
      expectDebugId(exchange);
    },
  },
  {
    name: "create a plan with a number for its name",
    request: (context) => ({
      method: "POST",
      path: "/v1/billing/plans",
      // The plan half of #313's measurement: a number for `name` and
      // `description` is no syntax error on Subscriptions v1 either. The
      // two missing objects keep it a refusal, so no plan is created.
      json: {
        product_id: context.get("productId"),
        name: 313,
        description: 313,
      },
      requestId: context.requestId("plan-number-name"),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(400);
      // Sandbox lists the two in either order from one request to the next.
      const named = issues(exchange);
      expect(named).toHaveLength(2);
      expect(named).toEqual(
        expect.arrayContaining([
          { field: "/billing_cycles", issue: "MISSING_REQUIRED_PARAMETER" },
          {
            field: "/payment_preferences",
            issue: "MISSING_REQUIRED_PARAMETER",
          },
        ]),
      );
      expectDebugId(exchange);
    },
  },
  {
    name: "read the plan back",
    request: (context) => ({
      method: "GET",
      path: `/v1/billing/plans/${context.get("planId")}`,
    }),
    expect: (exchange, context) => {
      expect(exchange.status).toBe(200);
      expect(text(exchange, "id")).toBe(context.get("planId"));
      expect(text(exchange, "status")).toBe("ACTIVE");
      const cycles = object(exchange).billing_cycles;
      if (!Array.isArray(cycles)) {
        throw new Error("Expected billing_cycles[] on a plan");
      }
      expect(cycles.length).toBeGreaterThan(0);
    },
  },
  {
    name: "list plans",
    request: (context) => ({
      method: "GET",
      path: `/v1/billing/plans?product_id=${context.get("productId")}&page_size=20&page=1`,
      headers: REPRESENTATION,
    }),
    expect: (exchange, context) => {
      expect(exchange.status).toBe(200);
      const plans = listOf(exchange, "plans");
      const ids = plans.map((plan) => (plan as { id?: unknown }).id);
      expect(ids).toContain(context.get("planId"));
      // The filter is what makes this step deterministic, so assert that it
      // held rather than assume it: a foreign product_id means the surface
      // ignored the parameter and answered with the whole account again,
      // which is the page-one roulette issue #314 is about. Collected as the
      // offending product ids, so a failure names them instead of printing
      // every plan that came back.
      const foreignProducts = plans
        .map(productIdOf)
        .filter((productId) => productId !== context.get("productId"));
      expect(foreignProducts).toEqual([]);
    },
    // One product's plans is still not one POPULATION: sandbox lists every
    // plan of this product the account holds, earlier runs included, and the
    // emulator lists its own, so the key-path union across elements would
    // report noise rather than drift (issue #314). The diff stays on THIS
    // run's plan, at full depth; the id and the filter are what `expect`
    // above holds on both surfaces.
    compareSubject: (body, context) =>
      elementById(body, "plans", context.get("planId")),
  },
  {
    // The list's minimal default (#847): every element without its billing
    // cycles, payment preferences, version or payee. Compared on this run's
    // plan, as the step above is.
    name: "list plans with no Prefer header, the minimal default",
    request: (context) => ({
      method: "GET",
      path: `/v1/billing/plans?product_id=${context.get("productId")}&page_size=20&page=1`,
    }),
    expect: (exchange, context) => {
      expect(exchange.status).toBe(200);
      // A missing plan reads as elementById's marker, whose one key fails
      // this with the reason printed.
      const plan = elementById(exchange.body, "plans", context.get("planId"));
      expect(Object.keys(plan ?? {}).sort()).toEqual([
        "create_time",
        "description",
        "id",
        "links",
        "name",
        "product_id",
        "status",
        "usage_type",
      ]);
    },
    compareSubject: (body, context) =>
      elementById(body, "plans", context.get("planId")),
  },
  {
    // Half of the reconciliation #257 asked for, and the half that says the
    // document is STRICTER than the API: `patch.from` is typed `string`, this
    // sends a number, and both surfaces apply the patch. The emulator agrees
    // because the slice hands `patch.from` to its handler
    // (scripts/vendor-openapi.mjs, `handlerOwned`), which is a relaxation
    // resting on this step — vendor the type back and this goes red.
    name: "patch a plan with a `from` the document types as a string",
    request: (context) => ({
      method: "PATCH",
      path: `/v1/billing/plans/${context.get("planId")}`,
      json: [
        {
          op: "replace",
          path: "/description",
          value: "emulator-contract wrong-typed from",
          from: 42,
        },
      ],
      requestId: context.requestId("plan-patch-wrong-typed-from"),
    }),
    expect: (exchange) => {
      // 204 and no body: PayPal's answer to every plan patch it accepts.
      expect(exchange.status).toBe(204);
      expect(exchange.body).toBeNull();
    },
  },
  {
    // The other half: an `op` outside the document's enum of six. This is a
    // refusal that MOVED with #257 — before the body was vendored the
    // emulator answered it from lib/emulator/handlers/plans.ts with a 422,
    // and sandbox answers 400 with a pointer at the member, which is what
    // the gate now sends.
    name: "patch a plan with an op the document does not publish",
    request: (context) => ({
      method: "PATCH",
      path: `/v1/billing/plans/${context.get("planId")}`,
      json: [
        {
          op: "banana",
          path: "/description",
          value: "emulator-contract",
        },
      ],
      requestId: context.requestId("plan-patch-unpublished-op"),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(400);
      // The pointer both surfaces send. The NAME is the recorded difference
      // below, so it is not asserted here.
      expect(issues(exchange).map((one) => one.field)).toContain("/0/op");
      expectDebugId(exchange);
    },
    knownDrift: knownDriftFor(
      "patch a plan with an op the document does not publish",
    ),
  },
  {
    // The third refusal #257 moved to the gate, and the one whose
    // measurement lived only in the pull request body until review of PR
    // #421 put it here: a patch member that is not an object. Both surfaces
    // answer `400 /0 MALFORMED_REQUEST_JSON` since #418 gave the `patch`
    // type that name in lib/emulator/openapi/schema.ts, so what was the
    // `error.details` entry on this step is now asserted instead. Before
    // the body was vendored both surfaces' answers were unreachable from
    // here: the handler refused this body with a 422 and no pointer.
    name: "patch a plan with a member that is not an object",
    request: (context) => ({
      method: "PATCH",
      path: `/v1/billing/plans/${context.get("planId")}`,
      json: ["not an object"],
      requestId: context.requestId("plan-patch-non-object-member"),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(400);
      // The pointer AND the name, at the member rather than at the document
      // (#257 for the pointer, #418 for the name, both credentialed).
      expect(issues(exchange)).toContainEqual({
        field: "/0",
        issue: "MALFORMED_REQUEST_JSON",
      });
      expectDebugId(exchange);
    },
    knownDrift: knownDriftFor(
      "patch a plan with a member that is not an object",
    ),
  },
  {
    name: "patch a plan with an empty patch array, the no-op boundary",
    request: (context) => ({
      method: "PATCH",
      path: `/v1/billing/plans/${context.get("planId")}`,
      json: [],
      requestId: context.requestId("plan-patch-empty"),
    }),
    expect: (exchange) => {
      // Measured credentialed (#418, three probe rounds): sandbox answers a
      // no-op patch 204 on this route, on the subscription and on the
      // product. The emulator refused it 422 INVALID_PARAMETER_VALUE with
      // prose about a non-empty array, a rule `patch_request` does not make
      // (no `minItems`) and PayPal does not enforce. This step is the one
      // that proves the acceptance, which is why item 1 of #418 could not be
      // closed by a rename.
      expect(exchange.status).toBe(204);
      expect(exchange.body).toBeNull();
    },
  },
  {
    name: "patch a plan with move, refused by name and by pointer",
    request: (context) => ({
      method: "PATCH",
      path: `/v1/billing/plans/${context.get("planId")}`,
      json: [{ op: "move", path: "/description", from: "/name" }],
      requestId: context.requestId("plan-patch-move"),
    }),
    expect: (exchange) => {
      // The row exactly as the probe recorded it (#257 and #418,
      // credentialed): 422, PayPal's own name for the refusal, and the
      // pointer with the member's index. The emulator answered
      // INVALID_PARAMETER_VALUE with no field at all, so a caller sending
      // four operations could not tell which one PayPal would not honor.
      expect(exchange.status).toBe(422);
      expect(text(exchange, "name")).toBe("UNPROCESSABLE_ENTITY");
      expect(issues(exchange)).toContainEqual({
        field: "/0/op",
        issue: "UNSUPPORTED_PATCH_OPERATION",
      });
      expectDebugId(exchange);
    },
  },
  {
    name: "patch a plan with copy, refused the same way as move",
    request: (context) => ({
      method: "PATCH",
      path: `/v1/billing/plans/${context.get("planId")}`,
      json: [{ op: "copy", path: "/description", from: "/name" }],
      requestId: context.requestId("plan-patch-copy"),
    }),
    expect: (exchange) => {
      // The second of the two ops PayPal refuses outright on this
      // vocabulary. Both are sent because `from` is unreadable at PayPal
      // precisely BECAUSE these two never run, which is the argument
      // `handlerOwned: [["patch", "from"]]` rests on: one op measured would
      // leave the other half of it unchecked.
      expect(exchange.status).toBe(422);
      expect(issues(exchange)).toContainEqual({
        field: "/0/op",
        issue: "UNSUPPORTED_PATCH_OPERATION",
      });
    },
  },
  {
    name: "patch a plan with a `path` that is not a string",
    request: (context) => ({
      method: "PATCH",
      path: `/v1/billing/plans/${context.get("planId")}`,
      json: [{ op: "replace", path: 42, value: "emulator-contract" }],
      requestId: context.requestId("plan-patch-wrong-typed-path"),
    }),
    expect: (exchange) => {
      // The v1 families' reading, measured (#418): 400, the member's own
      // pointer, and PayPal's name for it. Orders v2 answers the same
      // mistake 422 at `path`, which the orders scenario pins in the same
      // run so the two cannot be confused for one rule.
      expect(exchange.status).toBe(400);
      expect(issues(exchange)).toContainEqual({
        field: "/0/path",
        issue: "INVALID_PATCH_PATH",
      });
      expectDebugId(exchange);
    },
  },
  {
    name: "patch the product's description",
    request: (context) => ({
      method: "PATCH",
      path: `/v1/catalogs/products/${context.get("productId")}`,
      json: [
        {
          op: "replace",
          path: "/description",
          value: "PayPal Emulator contract suite, patched",
        },
      ],
      requestId: context.requestId("product-patch-description"),
    }),
    expect: (exchange) => {
      // The successful patch this route never had a step for, and the reason
      // it needs one now: #418 changed what this handler ACCEPTS, so the
      // path that still has to work is worth a request rather than an
      // assumption. 204 and no body, as PayPal documents.
      expect(exchange.status).toBe(204);
      expect(exchange.body).toBeNull();
    },
  },
  {
    name: "patch a product with an empty patch array, the no-op boundary",
    request: (context) => ({
      method: "PATCH",
      path: `/v1/catalogs/products/${context.get("productId")}`,
      json: [],
      requestId: context.requestId("product-patch-empty"),
    }),
    expect: (exchange) => {
      // Measured on this route too (#418): 204, where the handler answered
      // `400 / INVALID_PARAMETER_VALUE`.
      expect(exchange.status).toBe(204);
      expect(exchange.body).toBeNull();
    },
  },
  {
    name: "patch a product with move, refused by name and by pointer",
    request: (context) => ({
      method: "PATCH",
      path: `/v1/catalogs/products/${context.get("productId")}`,
      json: [{ op: "move", path: "/description", from: "/name" }],
      requestId: context.requestId("product-patch-move"),
    }),
    expect: (exchange) => {
      // The plan route's measurement applied to the other document that
      // vendors the same `patch` schema, and this step is what MEASURES it
      // here: the probe sent `move` to the plan alone. If sandbox answers a
      // product differently, the diff says so and the name becomes per
      // route rather than per vocabulary.
      expect(exchange.status).toBe(422);
      expect(issues(exchange)).toContainEqual({
        field: "/0/op",
        issue: "UNSUPPORTED_PATCH_OPERATION",
      });
    },
  },
  {
    name: "create a subscription",
    request: (context) => ({
      method: "POST",
      path: "/v1/billing/subscriptions",
      json: {
        plan_id: context.get("planId"),
        subscriber: {
          // Not a person: example.com is reserved by RFC 2606 exactly so a
          // test address can never reach anyone.
          email_address: `${context.name("subscriber")}@example.com`,
          name: { given_name: "Contract", surname: "Suite" },
        },
      },
      requestId: context.requestId("subscription-create"),
      headers: REPRESENTATION,
    }),
    expect: (exchange, context) => {
      expect(exchange.status).toBe(201);
      expect(text(exchange, "id")).not.toBe("");
      expect(text(exchange, "plan_id")).toBe(context.get("planId"));
      // Creation NEVER activates a subscription: the buyer has to approve it.
      expect(text(exchange, "status")).toBe("APPROVAL_PENDING");
      expect(linkRels(exchange)).toContain("approve");
      // Sandbox advertises the subscription's own PATCH from the create, even
      // though the call itself needs an ACTIVE or SUSPENDED subscription. The
      // emulator serves that route and says so too (issue #220) — this was a
      // knownDrift entry on `links` until it did.
      expect(linkRels(exchange)).toContain("edit");
    },
    capture: (exchange, context) => {
      const id = text(exchange, "id");
      context.set("subscriptionId", id);
      // PayPal only cancels a subscription that is ACTIVE or SUSPENDED, so a
      // 422 here is the DOCUMENTED outcome for an APPROVAL_PENDING one, not a
      // broken cleanup — it is tolerated rather than reported. The task is
      // registered at all because an approval that happened out of band (a
      // maintainer clicking the link) would leave an ACTIVE subscription, and
      // then this cancels it.
      context.cleanup.push({
        description: `cancel subscription ${id}`,
        request: {
          method: "POST",
          path: `/v1/billing/subscriptions/${id}/cancel`,
          json: { reason: "PayPal Emulator contract suite cleanup" },
        },
        tolerate: [422],
      });
    },
  },
  {
    // The minimal default #218 B.1 first met (#847): id, status, create time
    // and links, and no `plan_id`.
    name: "create a subscription with no Prefer header, the minimal default",
    request: (context) => ({
      method: "POST",
      path: "/v1/billing/subscriptions",
      json: {
        plan_id: context.get("planId"),
        subscriber: {
          email_address: `${context.name("minimal-subscriber")}@example.com`,
        },
      },
      requestId: context.requestId("subscription-minimal-create"),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(201);
      expect(topKeys(exchange)).toEqual([
        "create_time",
        "id",
        "links",
        "status",
      ]);
      expect(text(exchange, "status")).toBe("APPROVAL_PENDING");
      expect(linkRels(exchange)).toContain("approve");
    },
    capture: (exchange, context) => {
      const id = text(exchange, "id");
      // As the step above: a 422 is the documented answer for an
      // APPROVAL_PENDING subscription.
      context.cleanup.push({
        description: `cancel subscription ${id}`,
        request: {
          method: "POST",
          path: `/v1/billing/subscriptions/${id}/cancel`,
          json: { reason: "PayPal Emulator contract suite cleanup" },
        },
        tolerate: [422],
      });
    },
  },
  {
    name: "read the subscription back",
    request: (context) => ({
      method: "GET",
      path: `/v1/billing/subscriptions/${context.get("subscriptionId")}`,
    }),
    expect: (exchange, context) => {
      expect(exchange.status).toBe(200);
      expect(text(exchange, "id")).toBe(context.get("subscriptionId"));
      expect(text(exchange, "status")).toBe("APPROVAL_PENDING");
      // Same `edit PATCH` as the create above — see #220.
      expect(linkRels(exchange)).toContain("edit");
    },
  },
  {
    // The subscriptions half of #257, and the one refusal the two surfaces
    // spell identically: a patch member with no `op`. It has to be a BODY
    // refusal, because a well-formed patch of an APPROVAL_PENDING
    // subscription answers 404 INVALID_RESOURCE_ID at sandbox and 422
    // SUBSCRIPTION_STATUS_INVALID at the emulator (measured, #257) — body
    // validation runs before that lookup on both, which is the same property
    // the capture steps below rest on.
    //
    // Before the body was vendored this came from
    // lib/emulator/handlers/subscriptions.ts as a 422 with no pointer, so
    // this step is where "the refusal moved, and it moved to what PayPal
    // sends" is checked rather than argued.
    name: "patch a subscription with a member that has no op",
    request: (context) => ({
      method: "PATCH",
      path: `/v1/billing/subscriptions/${context.get("subscriptionId")}`,
      json: [{ path: "/custom_id", value: "SAMPLE" }],
      requestId: context.requestId("subscription-patch-no-op"),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(400);
      expect(issues(exchange)).toContainEqual({
        field: "/0/op",
        issue: "MISSING_REQUIRED_PARAMETER",
      });
    },
  },
  {
    name: "patch a subscription with an empty patch array, the no-op boundary",
    request: (context) => ({
      method: "PATCH",
      path: `/v1/billing/subscriptions/${context.get("subscriptionId")}`,
      json: [],
      requestId: context.requestId("subscription-patch-empty"),
    }),
    expect: (exchange) => {
      // Measured credentialed (#418): 204, and measured on a subscription in
      // exactly the state this suite can reach. That is what makes this row
      // say more than "the no-op is accepted": a WELL-FORMED patch of an
      // APPROVAL_PENDING subscription answers 404 INVALID_RESOURCE_ID at
      // sandbox (#257), so the 204 is decided in front of whatever refuses
      // a patch this subscription's state cannot take, and the emulator's
      // handler now answers it in that order too.
      //
      // `move` and `copy` are NOT sent to this route, for the reason the
      // `from` row is not: only the body layer is comparable here, and this
      // step is at that layer while a handler refusal would be compared
      // against sandbox's resource lookup. The emulator's own answer is
      // pinned offline in tests/unit/emulator-subscriptions-plans.test.ts.
      expect(exchange.status).toBe(204);
      expect(exchange.body).toBeNull();
    },
  },
  {
    name: "create a subscription with no plan_id",
    request: (context) => ({
      method: "POST",
      path: "/v1/billing/subscriptions",
      json: { subscriber: { email_address: "nobody@example.com" } },
      requestId: context.requestId("subscription-missing-plan"),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(400);
      expect(issues(exchange)).toContainEqual({
        field: "/plan_id",
        issue: "MISSING_REQUIRED_PARAMETER",
      });
    },
  },
  // ─── The capture endpoint's validation layer ───────────────────────────
  //
  // `POST /v1/billing/subscriptions/{id}/capture` needs an ACTIVE
  // subscription to DO anything, and sandbox approval is a browser flow on
  // paypal.com, so this suite can never reach the capture itself: the
  // subscription it creates is APPROVAL_PENDING, and every well-formed
  // capture against one answers 404 INVALID_RESOURCE_ID at sandbox (the
  // emulator answers 422 SUBSCRIPTION_STATUS_INVALID, which is why there is
  // no step for the success path or for the status refusal).
  //
  // What IS reachable is the VALIDATION layer, on both surfaces, because both
  // refuse a malformed body before they look the subscription up. That is how
  // the #228 probe measured this endpoint at all, so the three steps below
  // send three of the bodies it sent: the two whose names the emulator now
  // matches, and the one whose name it deliberately does not. A recorded
  // difference belongs in the MACHINERY, not in a comment — a `knownDrift`
  // entry prints on every green run and fails the moment the surfaces agree,
  // where a comment can only rot. The negative-amount step's entry is how
  // the one datum #228 could not collect arrived: the diff printed sandbox's
  // own `field=/amount/value issue=INVALID_CAPTURE_AMOUNT` (#318), the
  // emulator now emits that pair (#611), and the entry is gone.
  //
  // The string-amount entry does not declare `error.name`, and that is
  // measured rather than hoped: both surfaces answer `INVALID_REQUEST` on
  // this family's 400 (the plan step above carries the derivation). An
  // entry for it would be stale on arrival, and a stale entry hard-fails.
  //
  // The one thing still recorded in prose, because no step can carry it: the
  // emulator refuses an ABSENT `note`, an absent `capture_type` and
  // `note: ""`, which sandbox's pre-lookup layer let through to resource
  // lookup (`{}` reported only `/amount MISSING_REQUIRED_PARAMETER`). Those
  // refusals are the published document's own `required` list and
  // `minLength: 1`; whether sandbox applies them AFTER lookup could not be
  // probed, because every request answered 404 first. A step that sent `{}`
  // would compare a 400 against a 404 and record a `status` drift that says
  // nothing about the names, so the emulator holds the document and this
  // paragraph says why.
  {
    name: "capture a subscription with an over-long note",
    request: (context) => ({
      method: "POST",
      path: `/v1/billing/subscriptions/${context.get("subscriptionId")}/capture`,
      json: {
        // 129 characters: one past the document's `maxLength: 128`.
        note: "x".repeat(129),
        capture_type: "OUTSTANDING_BALANCE",
        amount: { currency_code: "USD", value: "1.00" },
      },
      requestId: context.requestId("subscription-capture-long-note"),
    }),
    expect: (exchange) => {
      // Validation happens before lookup on both surfaces, so this is a 400
      // even though the subscription is APPROVAL_PENDING — the one thing
      // that makes this endpoint's vocabulary testable from here.
      expect(exchange.status).toBe(400);
      // MEASURED at sandbox (#228): an over-long string is
      // INVALID_STRING_MAX_LENGTH, not the INVALID_STRING_LENGTH PayPal's
      // published refund example carries. Asserted on both surfaces rather
      // than left to the diff, because it is measured: if sandbox ever stops
      // answering it, this step says so instead of the emulator quietly
      // being right about a name nobody rechecked.
      expect(issues(exchange)).toContainEqual({
        field: "/note",
        issue: "INVALID_STRING_MAX_LENGTH",
      });
    },
  },
  {
    name: "capture a subscription with amount sent as a string",
    request: (context) => ({
      method: "POST",
      path: `/v1/billing/subscriptions/${context.get("subscriptionId")}/capture`,
      json: {
        note: "Charging the failed cycle",
        capture_type: "OUTSTANDING_BALANCE",
        // A money OBJECT is what the document asks for. `""` is what an
        // integration sends when its own amount field was never filled in.
        amount: "",
      },
      requestId: context.requestId("subscription-capture-string-amount"),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(400);
      // Both surfaces name a detail; WHICH name is the recorded difference
      // below, so it is not asserted here.
      expect(issues(exchange).length).toBeGreaterThan(0);
    },
    knownDrift: knownDriftFor(
      "capture a subscription with amount sent as a string",
    ),
  },
  {
    name: "capture a subscription with a negative amount",
    request: (context) => ({
      method: "POST",
      path: `/v1/billing/subscriptions/${context.get("subscriptionId")}/capture`,
      json: {
        note: "Charging the failed cycle",
        capture_type: "OUTSTANDING_BALANCE",
        // Syntactically money by the published pattern, and refused by both
        // surfaces: the pattern is what PayPal's runtime is stricter than.
        amount: { currency_code: "USD", value: "-29.00" },
      },
      requestId: context.requestId("subscription-capture-negative-amount"),
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(400);
      // Both details sandbox sends, on both surfaces: the name they always
      // agreed on (#228) and the capture endpoint's own, whose `field` #318
      // measured. Sandbox sends the two in either order from one request to
      // the next (#611 probe), so membership is asserted, not position.
      expect(issues(exchange)).toContainEqual({
        field: "/amount/value",
        issue: "INVALID_PARAMETER_VALUE",
      });
      expect(issues(exchange)).toContainEqual({
        field: "/amount/value",
        issue: "INVALID_CAPTURE_AMOUNT",
      });
    },
  },
  {
    name: "deactivate the plan",
    request: (context) => ({
      method: "POST",
      path: `/v1/billing/plans/${context.get("planId")}/deactivate`,
      json: {},
    }),
    expect: (exchange) => {
      // 204, and no body — PayPal's answer to every plan status action.
      expect(exchange.status).toBe(204);
      expect(exchange.body).toBeNull();
    },
  },
  {
    name: "activate the plan again",
    request: (context) => ({
      method: "POST",
      path: `/v1/billing/plans/${context.get("planId")}/activate`,
      json: {},
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(204);
      expect(exchange.body).toBeNull();
    },
  },
];

export const billingScenario: Scenario = {
  name: "Catalog products, billing plans and subscriptions",
  steps: billingSteps,
};

// ─── Webhooks ────────────────────────────────────────────────────────────────

/**
 * A public https endpoint PayPal will accept and nothing will ever be
 * delivered to. `example.com` is reserved (RFC 2606); the run id makes the
 * registration identifiable in the sandbox account's webhook list.
 */
function webhookUrl(runId: string): string {
  return `https://example.com/emulator-contract/${runId}`;
}

const webhookSteps: ScenarioStep[] = [
  {
    name: "register a webhook endpoint",
    request: (context) => ({
      method: "POST",
      path: "/v1/notifications/webhooks",
      json: {
        url: webhookUrl(context.runId),
        event_types: [
          { name: WEBHOOK_EVENTS.CAPTURE_COMPLETED },
          { name: WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED },
        ],
      },
      requestId: context.requestId("webhook-create"),
    }),
    expect: (exchange, context) => {
      expect(exchange.status).toBe(201);
      expect(text(exchange, "id")).not.toBe("");
      expect(text(exchange, "url")).toBe(webhookUrl(context.runId));
      const types = object(exchange).event_types;
      if (!Array.isArray(types)) {
        throw new Error("Expected event_types[] on a webhook endpoint");
      }
      expect(types.map((type) => (type as { name?: unknown }).name)).toContain(
        WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      );
    },
    capture: (exchange, context) => {
      const id = text(exchange, "id");
      context.set("webhookId", id);
      // PayPal allows ten endpoints per app, so this one MUST come back off:
      // a suite that leaked one per run would lock the app out on the
      // eleventh.
      context.cleanup.push({
        description: `delete webhook endpoint ${id}`,
        request: { method: "DELETE", path: `/v1/notifications/webhooks/${id}` },
      });
    },
  },
  {
    name: "list webhook endpoints",
    request: () => ({ method: "GET", path: "/v1/notifications/webhooks" }),
    expect: (exchange, context) => {
      expect(exchange.status).toBe(200);
      const webhooks = listOf(exchange, "webhooks");
      expect(webhooks.map((hook) => (hook as { id?: unknown }).id)).toContain(
        context.get("webhookId"),
      );
    },
    // Same reason as "list plans": the account's other endpoints are not
    // this suite's business. Compare the one this run registered.
    compareSubject: (body, context) =>
      elementById(body, "webhooks", context.get("webhookId")),
  },
  {
    name: "read one webhook endpoint",
    request: (context) => ({
      method: "GET",
      path: `/v1/notifications/webhooks/${context.get("webhookId")}`,
    }),
    expect: (exchange, context) => {
      expect(exchange.status).toBe(200);
      expect(text(exchange, "id")).toBe(context.get("webhookId"));
      // The endpoint's own self link, which is this very call — the emulator
      // now serves it (issue #218 C), so both surfaces answer it.
      expect(linkRels(exchange)).toContain("self");
    },
  },
  {
    name: "change the endpoint's url",
    request: (context) => ({
      method: "PATCH",
      path: `/v1/notifications/webhooks/${context.get("webhookId")}`,
      json: [
        {
          op: "replace",
          path: "/url",
          value: `${webhookUrl(context.runId)}/patched`,
        },
      ],
    }),
    expect: (exchange, context) => {
      expect(exchange.status).toBe(200);
      expect(text(exchange, "url")).toBe(
        `${webhookUrl(context.runId)}/patched`,
      );
      // The id must survive a patch: every stored delivery and every
      // verify-webhook-signature call names it.
      expect(text(exchange, "id")).toBe(context.get("webhookId"));
    },
  },
  {
    name: "patch the endpoint with an empty patch array, which this route refuses",
    request: (context) => ({
      method: "PATCH",
      path: `/v1/notifications/webhooks/${context.get("webhookId")}`,
      json: [],
    }),
    expect: (exchange) => {
      // The one patch route of the five that refuses a no-op, measured
      // credentialed (#418, three probe rounds): `400
      // WEBHOOK_PATCH_REQUEST_NO_CHANGE`, where the plan, subscription and
      // product patches answer 204. This step exists because #418 made
      // those three accept one, and a shared rule would have flattened this
      // route with them: it is the boundary that keeps the change honest.
      //
      // The code sits in the envelope's `name` with an empty `details[]`,
      // which is why the assertion reads `name` rather than `issues()`.
      // #418 measured the status and the code and inferred the envelope
      // from this family's own 404 (#218 B.2); #613's probe observed it,
      // `details: []` in all three rounds.
      expect(exchange.status).toBe(400);
      expect(text(exchange, "name")).toBe("WEBHOOK_PATCH_REQUEST_NO_CHANGE");
      expectDebugId(exchange);
    },
  },
  {
    name: "patch the endpoint with a `path` that is not a string",
    request: (context) => ({
      method: "PATCH",
      path: `/v1/notifications/webhooks/${context.get("webhookId")}`,
      json: [{ op: "replace", path: 42, value: "https://example.com/x" }],
    }),
    expect: (exchange) => {
      // The fourth v1 patch family on #418's item 4, which measured it as
      // the other three's `400 /0/path INVALID_PATCH_PATH`. Sandbox no
      // longer answers that here: on 2026-10-01 this step failed on the
      // sandbox side before any comparison, and #613's probe (credentialed,
      // three rounds, the same answer every round) measured a scalar `path`
      // as the LEGACY envelope, `400 INVALID_WEBHOOK_PATCH_REQUEST` with an
      // empty `details[]`, the same shape as the no-op step above. So the
      // assertion reads `name`, and `details[]` being empty is part of what
      // an integration meets: a handler that reads `details[0].issue` here
      // finds nothing.
      expect(exchange.status).toBe(400);
      expect(text(exchange, "name")).toBe("INVALID_WEBHOOK_PATCH_REQUEST");
      expect(object(exchange).details).toEqual([]);
      expectDebugId(exchange);
    },
  },
  {
    name: "patch the endpoint at a pointer it does not have",
    request: (context) => ({
      method: "PATCH",
      path: `/v1/notifications/webhooks/${context.get("webhookId")}`,
      json: [{ op: "replace", path: "/nope", value: "x" }],
    }),
    expect: (exchange) => {
      // The emulator answered this `400 INVALID_REQUEST /nope
      // FIELD_NOT_PATCHABLE` until #692 measured sandbox (credentialed,
      // 2026-10-02, three probe rounds, the same answer every round): a
      // `replace` of a pointer the endpoint does not have cannot be
      // applied, and that is the legacy `400 INVALID_WEBHOOK_PATCH_REQUEST`
      // with an empty `details[]`, the same envelope as the step above.
      expect(exchange.status).toBe(400);
      expect(text(exchange, "name")).toBe("INVALID_WEBHOOK_PATCH_REQUEST");
      expect(object(exchange).details).toEqual([]);
      expectDebugId(exchange);
    },
  },
  {
    name: "add the endpoint's url, which this route applies as a replace",
    request: (context) => ({
      method: "PATCH",
      path: `/v1/notifications/webhooks/${context.get("webhookId")}`,
      json: [
        {
          op: "add",
          path: "/url",
          value: `${webhookUrl(context.runId)}/added`,
        },
      ],
    }),
    expect: (exchange, context) => {
      // PayPal's description says this route "supports only the replace
      // operation", and the emulator refused `add` with INVALID_PATCH_OPERATION
      // on that word. Sandbox answers `200` with the url applied (#692,
      // credentialed, three probe rounds), so an integration that sends
      // `add` works there and must work offline too.
      expect(exchange.status).toBe(200);
      expect(text(exchange, "url")).toBe(`${webhookUrl(context.runId)}/added`);
      expect(text(exchange, "id")).toBe(context.get("webhookId"));
    },
  },
  {
    name: "patch the endpoint with an `op` outside the enum",
    request: (context) => ({
      method: "PATCH",
      path: `/v1/notifications/webhooks/${context.get("webhookId")}`,
      json: [{ op: 42, path: "/url", value: "https://example.com/x" }],
    }),
    expect: (exchange) => {
      // The webhook twin of the plan route's "patch a plan with an op the
      // document does not publish", and unlike that one it compares exact:
      // sandbox answers `400 INVALID_REQUEST /0/op MALFORMED_REQUEST_JSON`
      // with `links: []` (#692, three probe rounds), and this route's
      // handler owns `op` so it can say the same (`handlerOwned` in
      // scripts/vendor-openapi.mjs).
      expect(exchange.status).toBe(400);
      expect(issues(exchange)).toEqual([
        { field: "/0/op", issue: "MALFORMED_REQUEST_JSON" },
      ]);
      expectDebugId(exchange);
    },
  },
  {
    name: "replace the endpoint's url with a number",
    request: (context) => ({
      method: "PATCH",
      path: `/v1/notifications/webhooks/${context.get("webhookId")}`,
      json: [{ op: "replace", path: "/url", value: 42 }],
    }),
    expect: (exchange) => {
      // A third envelope on this one route (#692, three probe rounds):
      // `400 VALIDATION_ERROR`, whose `details[].issue` is PROSE on a
      // slash-less `field`, where the emulator answered `/url
      // INVALID_PARAMETER_SYNTAX`. A handler that switches on issue NAMES
      // finds none here.
      expect(exchange.status).toBe(400);
      expect(text(exchange, "name")).toBe("VALIDATION_ERROR");
      expect(issues(exchange)).toEqual([
        { field: "url", issue: "Not a valid webhook URL" },
      ]);
      expectDebugId(exchange);
    },
  },
  {
    name: "list the event types PayPal can send",
    sandboxOnly:
      "the emulator publishes no event-type catalogue endpoint; PayPal Emulator's own " +
      "list is the checked-in one in types/index.ts (WEBHOOK_EVENTS), audited " +
      "against PayPal's published names by tests/unit/coverage-catalogue.test.ts",
    request: () => ({
      method: "GET",
      path: "/v1/notifications/webhooks-event-types",
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(200);
      const types = object(exchange).event_types;
      if (!Array.isArray(types)) {
        throw new Error("Expected event_types[] from the catalogue");
      }
      expect(types.map((type) => (type as { name?: unknown }).name)).toContain(
        WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      );
    },
  },
  {
    name: "ask PayPal to simulate an event",
    sandboxOnly:
      "simulate-event is PayPal's own delivery simulator; offline PayPal Emulator " +
      "fires its own signed deliveries instead (lib/emulator/events.ts), so " +
      "there is nothing to compare",
    request: async (context) => {
      // Deferred import: the contract suite's temp data dir is in place
      // before lib/paypal-api first reads PayPal Emulator's environment. Belt and
      // braces since #285: that answer is read per call, not at module load.
      // The builder is reused rather than copied so the request this suite
      // contracts is byte-for-byte the one PayPal Emulator's Test Lab sends.
      const { simulateEventBody } = await import("@/lib/paypal-api");
      return {
        method: "POST",
        path: "/v1/notifications/simulate-event",
        json: simulateEventBody(
          context.get("webhookId"),
          WEBHOOK_EVENTS.CAPTURE_COMPLETED,
        ),
      };
    },
    expect: (exchange) => {
      // PayPal accepts the simulation and delivers asynchronously.
      expect([200, 202]).toContain(exchange.status);
      expect(text(exchange, "event_type")).toBe(
        WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      );
    },
  },
  {
    // #1267: PayPal publishes no sample for CHECKOUT.ORDER.COMPLETED, so the
    // emulator's order-shaped resource (buildResourcePayload in
    // lib/emulator/events.ts) is inferred. The response here carries the
    // event PayPal builds; a credentialed run compares its resource_type,
    // resource_version and resource key paths with the emulator's and
    // records the result on the issue.
    name: "ask PayPal to simulate an order completed event",
    sandboxOnly:
      "simulate-event is PayPal's own delivery simulator; offline PayPal Emulator " +
      "sends CHECKOUT.ORDER.COMPLETED itself after an order capture " +
      "(lib/emulator/events.ts), so there is nothing to compare",
    request: async (context) => {
      // Deferred for the same reason as the step above: the suite's temp
      // data dir must exist before lib/paypal-api first loads.
      const { simulateEventBody } = await import("@/lib/paypal-api");
      return {
        method: "POST",
        path: "/v1/notifications/simulate-event",
        json: simulateEventBody(
          context.get("webhookId"),
          WEBHOOK_EVENTS.ORDER_COMPLETED,
        ),
      };
    },
    expect: (exchange) => {
      expect([200, 202]).toContain(exchange.status);
      expect(text(exchange, "event_type")).toBe(WEBHOOK_EVENTS.ORDER_COMPLETED);
    },
  },
  {
    name: "verify a signature that was never valid",
    request: (context) => ({
      method: "POST",
      path: "/v1/notifications/verify-webhook-signature",
      json: {
        auth_algo: "SHA256withRSA",
        cert_url:
          "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-360caa42-fca2a594-1d93a270",
        transmission_id: `${context.runId}-00000000-0000-0000-0000-000000000000`,
        transmission_sig: "bm90LWEtc2lnbmF0dXJl",
        transmission_time: "2026-01-01T00:00:00Z",
        webhook_id: context.get("webhookId"),
        webhook_event: {
          id: `WH-${context.runId}`,
          event_type: WEBHOOK_EVENTS.CAPTURE_COMPLETED,
          resource_type: "capture",
          resource: { id: "0WY12345AB678901C", status: "COMPLETED" },
        },
      },
    }),
    expect: (exchange) => {
      // The only answer that is safe: a fabricated signature must never
      // verify. FAILURE is final at PayPal, and the emulator says so too.
      expect(exchange.status).toBe(200);
      expect(text(exchange, "verification_status")).toBe("FAILURE");
    },
  },
  {
    name: "delete the webhook endpoint",
    request: (context) => ({
      method: "DELETE",
      path: `/v1/notifications/webhooks/${context.get("webhookId")}`,
    }),
    expect: (exchange) => {
      expect(exchange.status).toBe(204);
      expect(exchange.body).toBeNull();
    },
  },
  {
    name: "delete the webhook endpoint again",
    request: (context) => ({
      method: "DELETE",
      path: `/v1/notifications/webhooks/${context.get("webhookId")}`,
    }),
    expect: (exchange) => {
      // The 404 an integration's retry hits after a successful delete.
      //
      // Webhooks v1 answers the LEGACY gateway envelope here, not the
      // Orders-v2-style `RESOURCE_NOT_FOUND` the rest of this suite sees:
      // `{ name: "INVALID_RESOURCE_ID", message: "Resource id is invalid",
      // debug_id, information_link, details: [], links: [] }` — the name an
      // integration branches on is the ISSUE name, and `details[]` is empty
      // (issue #218 B.2, observed on sandbox).
      expect(exchange.status).toBe(404);
      expect(text(exchange, "name")).toBe("INVALID_RESOURCE_ID");
      expectDebugId(exchange);
    },
  },
];

export const webhookScenario: Scenario = {
  name: "Webhooks v1",
  steps: webhookSteps,
};

// ─── Invoicing v2 ────────────────────────────────────────────────────────────
//
// Issue #265. Three requests PayPal Emulator used to refuse and sandbox answers 201 to
// (PR #259, credentialed): a blank item name, an invoice with no items and
// nobody to bill, and a lower-case `detail.currency_code`. The rules went;
// these steps are what keeps the claim measured, because a comment saying
// "PayPal refuses this" is exactly what was wrong the first time. The last
// step is the control: a genuinely malformed invoice must still be refused,
// or "takes a blank name" has quietly become "takes anything".
//
// Every draft is deleted in cleanup. Sandbox needs the app's token to carry
// the Invoicing scope. When #265 landed the contract app's did not (#416):
// the first step answered 403 NOT_AUTHORIZED and the run stopped there, so
// no later step, the `{}` control included, has been sent to sandbox yet.

/** A recipient address nothing will ever be delivered to (RFC 2606). */
const INVOICE_RECIPIENT = "emulator-contract-buyer@example.com";

/** One line item, `.00` cents. */
const INVOICE_ITEM = {
  name: "Contract item",
  quantity: "1",
  unit_amount: { currency_code: "USD", value: "10.00" },
};

/**
 * A draft's `detail`, carrying this run's name in `note` so a draft cleanup
 * missed is recognisable in the sandbox account.
 */
function invoiceDetail(
  context: ScenarioContext,
  label: string,
  currencyCode = "USD",
): Record<string, unknown> {
  return { currency_code: currencyCode, note: context.name(label) };
}

/** The 201 every create below owes, on both surfaces. */
function expectDraft(exchange: ContractExchange): void {
  expect(exchange.status).toBe(201);
  expect(text(exchange, "id")).not.toBe("");
  expect(text(exchange, "status")).toBe("DRAFT");
}

/** Delete the draft a create made, in cleanup. */
function deleteDraft(
  exchange: ContractExchange,
  context: ScenarioContext,
): void {
  const id = text(exchange, "id");
  context.cleanup.push({
    description: `delete draft invoice ${id}`,
    request: { method: "DELETE", path: `/v2/invoicing/invoices/${id}` },
  });
}

const invoicingSteps: ScenarioStep[] = [
  {
    name: "create a draft invoice",
    request: (context) => ({
      method: "POST",
      path: "/v2/invoicing/invoices",
      json: {
        detail: invoiceDetail(context, "invoice"),
        primary_recipients: [
          { billing_info: { email_address: INVOICE_RECIPIENT } },
        ],
        items: [INVOICE_ITEM],
      },
      headers: REPRESENTATION,
    }),
    expect: expectDraft,
    capture: deleteDraft,
  },
  {
    name: "create an invoice whose item name is blank",
    request: (context) => ({
      method: "POST",
      path: "/v2/invoicing/invoices",
      json: {
        detail: invoiceDetail(context, "invoice-blank-item-name"),
        primary_recipients: [
          { billing_info: { email_address: INVOICE_RECIPIENT } },
        ],
        items: [{ ...INVOICE_ITEM, name: "   " }],
      },
      headers: REPRESENTATION,
    }),
    // 201, stored as " " (PR #259). The emulator refused it with
    // `/items/0/name MISSING_REQUIRED_PARAMETER` until #265.
    expect: expectDraft,
    capture: deleteDraft,
  },
  {
    name: "create an invoice with no items and nobody to bill",
    request: (context) => ({
      method: "POST",
      path: "/v2/invoicing/invoices",
      json: { detail: invoiceDetail(context, "invoice-empty") },
      headers: REPRESENTATION,
    }),
    // 201 (PR #259). The document's `item_list` and `recipient_info_list`
    // are both `minItems: 0`; the emulator refused the absence of either
    // until #265.
    expect: expectDraft,
    capture: deleteDraft,
  },
  {
    name: "create an invoice with a lower-case currency code",
    request: (context) => ({
      method: "POST",
      path: "/v2/invoicing/invoices",
      json: {
        detail: invoiceDetail(context, "invoice-lower-case", "usd"),
        primary_recipients: [
          { billing_info: { email_address: INVOICE_RECIPIENT } },
        ],
        items: [INVOICE_ITEM],
      },
      headers: REPRESENTATION,
    }),
    // 201 (PR #259), where Subscriptions v1 refuses the same value. The
    // emulator refused it with `/detail/currency_code
    // INVALID_PARAMETER_SYNTAX` until #265.
    expect: expectDraft,
    capture: deleteDraft,
  },
  {
    name: "create an invoice with no detail, which is refused",
    request: () => ({
      method: "POST",
      path: "/v2/invoicing/invoices",
      json: {},
    }),
    expect: (exchange) => {
      // The control. Measured (PR #259): `400 INVALID_REQUEST` with
      // `/detail MISSING_REQUIRED_PARAMETER`, the one field `invoice`
      // requires. Answered offline by the vendored slice's gate, before the
      // handler runs.
      expect(exchange.status).toBe(400);
      expect(text(exchange, "name")).toBe("INVALID_REQUEST");
      expect(issues(exchange)).toContainEqual({
        field: "/detail",
        issue: "MISSING_REQUIRED_PARAMETER",
      });
      expectDebugId(exchange);
    },
  },
];

export const invoicingScenario: Scenario = {
  name: "Invoicing v2",
  steps: invoicingSteps,
};

/** Every scenario, in the order a run executes them. */
export const CONTRACT_SCENARIOS: readonly Scenario[] = [
  oauthScenario,
  ordersScenario,
  billingScenario,
  webhookScenario,
  invoicingScenario,
];
