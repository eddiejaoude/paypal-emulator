/**
 * The `Prefer` request header: which body a successful call answers with.
 *
 * Every operation below declares `Prefer` in its vendored document, with
 * `"default": "return=minimal"` and "A minimal response includes the `id`,
 * `status` and HATEOAS links" (lib/explorer/catalog/checkout_orders_v2.json,
 * and the same parameter on the other eleven operations that declare it).
 * The emulator used to ignore the header and always answer the whole
 * resource, so a handler that read `intent`, `purchase_units[0].amount` or
 * `plan_id` off a create passed offline and read `undefined` on its first
 * sandbox run (#847).
 *
 * Everything here was measured against sandbox on 2026-10-09 for #847, three
 * probe rounds on the contract app, every operation below asked with no
 * header, with `return=minimal`, with `return=representation` and with the
 * malformed values each grammar comment names. PayPal answers the header in
 * THREE grammars, by operation rather than by family, and none of them is
 * RFC 7240's (no `Preference-Applied` header came back on any answer):
 *
 *   orders    Orders v2 create, capture and authorize. A comma-separated
 *             list whose every token is exactly `return=minimal`,
 *             `return=representation` or `respond-async`, case-sensitive and
 *             with no space around `=`. Anything else, the empty string
 *             included, is `400 INVALID_REQUEST` naming the header, and that
 *             refusal comes before the body is validated. `return=minimal`
 *             wins over `return=representation` in either order.
 *   single    Payments v2 authorization capture. One value, either return,
 *             in any case; empty is the default. A list, or any other value,
 *             is the same 400 in that route's envelope.
 *   exact     The refund, the void, and the Subscriptions v1 and Catalog
 *             Products v1 operations. The full resource only for
 *             `return=representation` alone, in any case; every other value,
 *             a list containing it included, answers minimal and is never
 *             refused.
 *
 * Only an HTTP request carries a header to read. A caller that reaches the
 * router in-process passes no headers (handlers/router.ts,
 * EmulatorRequestOptions) and gets the full body, but no such caller reaches
 * an operation below today: the in-process server actions call approve,
 * vault reads, dispute actions and subscription lifecycle routes. PayPal Emulator's
 * Test Lab and Payments page reach these operations over HTTP through
 * lib/paypal-api.ts, get the minimal default like any integration, and read
 * only what it carries (an id, links, and an authorization id inside
 * `payments`).
 *
 * `respond-async` alone answers the minimal 201 rather than the 202 the
 * vendored document publishes for it: measured on sandbox for #847, a create
 * with `Prefer: respond-async` answered 201 with id, status and links.
 */

import {
  asObject,
  type EmulatorResponse,
  type Json,
  type LinkDecoration,
} from "@/lib/emulator/wire";
import { invalidRequest, type ValidationDetail } from "@/lib/emulator/validate";

/** What the caller asked for, once the header has been read. */
export type Preference = "minimal" | "representation";

/** The answer to read off a request that may proceed. */
export interface Preferred {
  /** Method and path template, as `findOperation` names it. */
  readonly operation: string;
  readonly preference: Preference;
}

/** A request whose header PayPal refuses before it reads anything else. */
export interface PreferRefused {
  readonly refusal: EmulatorResponse;
}

type Grammar = "orders" | "single" | "exact";

interface PreferRule {
  readonly grammar: Grammar;
  /**
   * The minimal body a 2xx answers, from the full one the handler built.
   * Null for the void, whose minimal answer has no body at all.
   */
  readonly minimal: ((body: Json) => Json) | null;
}

/** Keep `keys` of `body`, in the order the body has them. */
function pick(body: Json, keys: readonly string[]): Json {
  return Object.fromEntries(
    Object.entries(body).filter(([key]) => keys.includes(key)),
  );
}

/**
 * An Orders v2 order, minimal: the id, the status, the payment source the
 * order names, and the links. Measured: a create with no payment answers
 * those alone, `payment_source.paypal` as `{}` for a wallet the buyer has yet
 * to approve.
 *
 * Where money moved, the purchase units come too, each reduced to its
 * `reference_id` and its `payments`: measured on a card create that captured
 * or authorized in the call, and on a `/capture` and an `/authorize` after
 * `confirm-payment-source` named a card. None of those carries `intent`,
 * `create_time`, `update_time` or a unit's `amount` and `payee`.
 *
 * `payer` and a unit's `shipping` are kept on PayPal's documented word, not a
 * measurement: the Orders v2 capture sample, which sends no `Prefer`, answers
 * both beside `payments` and nothing else
 * (https://developer.paypal.com/docs/api/orders/v2/#orders_capture). A
 * wallet capture needs the buyer approval sandbox cannot give headlessly,
 * and a card order carries neither, so no run has seen one.
 */
function minimalOrder(body: Json): Json {
  const units = Array.isArray(body.purchase_units) ? body.purchase_units : [];
  const paid = units.some((unit) => asObject(unit).payments !== undefined);
  const order = pick(body, [
    "id",
    "status",
    "payment_source",
    "payer",
    "links",
  ]);
  if (!paid) return order;
  return {
    ...order,
    purchase_units: units.map((unit) =>
      pick(asObject(unit), ["reference_id", "shipping", "payments"]),
    ),
  };
}

/** A capture, an authorization capture or a refund: id, status and links. */
const MINIMAL_PAYMENT_KEYS = ["id", "status", "links"];

/**
 * What a minimal plan carries, on its create and as a list element alike:
 * no billing cycles, no payment preferences, no `quantity_supported`, no
 * `update_time`, and on the list no `version` or `payee`. Measured on both.
 */
const MINIMAL_PLAN_KEYS = [
  "id",
  "product_id",
  "name",
  "description",
  "status",
  "usage_type",
  "create_time",
  "links",
];

/** The plan list's envelope is unchanged; its elements are minimal plans. */
function minimalPlanList(body: Json): Json {
  const plans = Array.isArray(body.plans) ? body.plans : [];
  return {
    ...body,
    plans: plans.map((plan) => pick(asObject(plan), MINIMAL_PLAN_KEYS)),
  };
}

/**
 * Every operation that declares `Prefer` and that the emulator serves, keyed
 * as `findOperation` names it. `confirm-payment-source` and `reauthorize`
 * declare it too and are not served (/docs/emulator).
 */
const PREFER_RULES: Record<string, PreferRule> = {
  "POST /v2/checkout/orders": { grammar: "orders", minimal: minimalOrder },
  "POST /v2/checkout/orders/{id}/capture": {
    grammar: "orders",
    minimal: minimalOrder,
  },
  "POST /v2/checkout/orders/{id}/authorize": {
    grammar: "orders",
    minimal: minimalOrder,
  },
  "POST /v2/payments/authorizations/{authorization_id}/capture": {
    grammar: "single",
    minimal: (body) => pick(body, MINIMAL_PAYMENT_KEYS),
  },
  "POST /v2/payments/authorizations/{authorization_id}/void": {
    grammar: "exact",
    minimal: null,
  },
  "POST /v2/payments/captures/{capture_id}/refund": {
    grammar: "exact",
    minimal: (body) => pick(body, MINIMAL_PAYMENT_KEYS),
  },
  "POST /v1/billing/subscriptions": {
    grammar: "exact",
    // Measured, as #218 B.1 first saw it: the create time is the one field
    // a minimal subscription carries beyond id, status and links.
    minimal: (body) => pick(body, ["id", "status", "create_time", "links"]),
  },
  "POST /v1/billing/plans": {
    grammar: "exact",
    minimal: (body) => pick(body, MINIMAL_PLAN_KEYS),
  },
  "GET /v1/billing/plans": { grammar: "exact", minimal: minimalPlanList },
  "POST /v1/catalogs/products": {
    grammar: "exact",
    // Sandbox sends `description` only when the create sent one. The full
    // body here carries `""` for none, which this keeps (#970).
    minimal: (body) =>
      pick(body, ["id", "name", "description", "create_time", "links"]),
  },
};

/**
 * The operations the header shapes, for the guard that holds this table to
 * the operations PayPal's documents declare it on
 * (tests/unit/emulator-prefer.test.ts).
 */
export const PREFER_OPERATIONS: readonly string[] = Object.keys(PREFER_RULES);

/** The tokens the Orders v2 grammar accepts, and nothing else. */
const ORDERS_TOKENS: Record<string, true> = {
  "return=minimal": true,
  "return=representation": true,
  "respond-async": true,
};

/**
 * Where each refusing grammar's 400 decorates its link, measured on the
 * refusal itself: Orders v2 sends `method`, unlike its own body refusals'
 * `encType`, and the authorization capture sends `encType`.
 */
const REFUSAL_DECORATION: Record<"orders" | "single", LinkDecoration> = {
  orders: "method",
  single: "encType",
};

/**
 * The 400 a malformed header earns. The value is echoed as sent, and an
 * empty header is named with no `value` at all, as sandbox names it.
 */
function refused(grammar: "orders" | "single", header: string): PreferRefused {
  const detail: ValidationDetail = {
    field: "prefer",
    ...(header === "" ? {} : { value: header }),
    location: "header",
    issue: "INVALID_PARAMETER_VALUE",
    description: "The value of a field is invalid.",
  };
  return {
    refusal: invalidRequest([detail], REFUSAL_DECORATION[grammar]),
  };
}

/** The preference `header` states in `grammar`, or the refusal it earns. */
function read(
  grammar: Grammar,
  header: string | null,
): Preference | PreferRefused {
  if (header === null) return "minimal";
  switch (grammar) {
    case "orders": {
      const tokens = header.split(",").map((token) => token.trim());
      if (!tokens.every((token) => Object.hasOwn(ORDERS_TOKENS, token))) {
        return refused(grammar, header);
      }
      return tokens.includes("return=representation") &&
        !tokens.includes("return=minimal")
        ? "representation"
        : "minimal";
    }
    case "single": {
      const value = header.trim().toLowerCase();
      if (value === "" || value === "return=minimal") return "minimal";
      if (value === "return=representation") return "representation";
      return refused(grammar, header);
    }
    case "exact":
      return header.trim().toLowerCase() === "return=representation"
        ? "representation"
        : "minimal";
  }
}

/**
 * What a request to `operation` asked for, the refusal its header earns, or
 * null when the operation declares no `Prefer` (or the emulator serves no
 * such operation).
 */
export function requestPreference(
  operation: string | null,
  headers: Headers,
): Preferred | PreferRefused | null {
  const rule = operation === null ? undefined : PREFER_RULES[operation];
  if (operation === null || rule === undefined) return null;
  const preference = read(rule.grammar, headers.get("prefer"));
  return typeof preference === "string"
    ? { operation, preference }
    : preference;
}

/**
 * The response as the preference shapes it. A refusal and a body that is not
 * an object pass through, as does anything asked for in full: the handlers
 * build the full resource, and minimal is a projection of it.
 *
 * The void is the one answer this cannot shape alone, because its full body
 * is not something its handler builds (it answers 204): the router reads the
 * authorization for it (see `voidRepresentation`).
 */
export function shapeForPreference(
  preferred: Preferred,
  response: EmulatorResponse,
): EmulatorResponse {
  if (preferred.preference === "representation") return response;
  if (response.status < 200 || response.status >= 300) return response;
  const minimal = PREFER_RULES[preferred.operation]?.minimal;
  const body = response.body;
  if (!minimal || typeof body !== "object" || body === null) return response;
  if (Array.isArray(body) || body instanceof Uint8Array) return response;
  return { ...response, body: minimal(asObject(body)) };
}

/** The void, keyed as `findOperation` names it. */
export const VOID_OPERATION =
  "POST /v2/payments/authorizations/{authorization_id}/void";

/**
 * The void's 200 for `return=representation`, from the authorization read
 * its 204 leaves behind. Measured: the authorization, VOIDED, with `amount`,
 * `seller_protection`, the three times and a `self` link alone. The read
 * carries `supplementary_data` and the `capture`, `void` and `up` links
 * beside those, as sandbox's read does (#917), and sandbox's void sends none
 * of them, so they are dropped here rather than taught.
 */
export function voidRepresentation(read: EmulatorResponse): EmulatorResponse {
  const body = asObject(read.body);
  const links = Array.isArray(body.links) ? body.links : [];
  return {
    status: 200,
    body: {
      ...pick(body, [
        "id",
        "status",
        "amount",
        "seller_protection",
        "expiration_time",
        "create_time",
        "update_time",
      ]),
      links: links.filter((link) => asObject(link).rel === "self"),
    },
  };
}
