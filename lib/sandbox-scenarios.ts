/**
 * Sandbox test scenarios: PayPal's documented test values, scoped to the
 * endpoints PayPal documents them for, with the answer to expect (#351).
 *
 * A test card, a rejection trigger, a 3D Secure card and a
 * `PayPal-Mock-Response` code are each only meaningful on some endpoints,
 * and a developer used to keep PayPal's pages open to find out which. Here
 * each one is a scenario that names its endpoints, states what PayPal answers
 * BEFORE the call is made, links the page that defines that answer, and
 * carries the values it writes into an API Explorer draft.
 *
 * Nothing is invented: every scenario is generated from the two tables the
 * emulator itself answers from, `lib/test-cards.ts` (PayPal's card-testing
 * tables) and `lib/emulator/mock-codes.ts` (PayPal's negative-testing codes).
 * That is also why no scenario is sandbox-only: the emulator reads the same
 * row the scenario was built from, and tests/unit/sandbox-scenarios.test.ts
 * sends every scenario through the emulator and holds its answer to the
 * `expected` sentence below. A value the emulator had no contract for would
 * need an entry that says so; there is none today.
 *
 * Client-safe: data and pure functions only, read by the Explorer and the
 * Test Lab in the browser and by the Explorer's Server Action and the
 * recording proxy on the server, so all four agree on which scenario applies
 * where.
 */

import {
  MOCK_CODES,
  mockApplicationCode,
  mockCodeStatus,
  type MockOperation,
} from "@/lib/emulator/mock-codes";
import {
  REJECTED_AVS_CODE,
  REJECTED_CVV_CODE,
  REJECTION_TRIGGERS,
  SUCCESS_TEST_CARDS,
  THREE_DS_TEST_CARDS,
  type TestCard,
  type ThreeDSecureOutcome,
} from "@/lib/test-cards";

/** The groups the scenario picker shows, in the order it shows them. */
export const SCENARIO_KINDS = [
  "card",
  "decline",
  "three-d-secure",
  "negative-testing",
] as const;

export type ScenarioKind = (typeof SCENARIO_KINDS)[number];

export const SCENARIO_KIND_LABEL: Record<ScenarioKind, string> = {
  card: "Cards that succeed",
  decline: "Card declines",
  "three-d-secure": "3D Secure",
  "negative-testing": "Negative testing",
};

export interface SandboxScenario {
  /** PayPal Emulator's id, stored on the recorded request. Never sent to PayPal. */
  id: string;
  kind: ScenarioKind;
  label: string;
  /**
   * The API Explorer operation ids (`"POST /v2/checkout/orders"`) PayPal
   * documents this scenario for. Nowhere else can it be picked or recorded.
   */
  operations: readonly string[];
  /** What PayPal answers, stated before the call is made. */
  expected: string;
  /** The PayPal page that defines the answer. */
  source: string;
  /** Top-level body members the scenario sets, each replaced whole. */
  body?: Readonly<Record<string, unknown>>;
  /**
   * Body members filled in leaf by leaf: each leaf is written only while the
   * draft has no value there yet, so a request the developer already built
   * keeps its own amount, and a half-built one keeps what was typed.
   *
   * A leaf under a member `body` also sets is the exception: `applyScenario`
   * writes `body` first, so that leaf lands on the member just replaced and
   * is written every time, whatever the draft held. That is the card's
   * expiry: after an insert it is always the scenario's, and the developer's
   * to change afterwards.
   */
  fill?: Readonly<Record<string, unknown>>;
  /** The `mock_application_codes` value the scenario sends. */
  mockCode?: string;
}

/** The header a negative-testing scenario sets, as PayPal spells it. */
export const MOCK_RESPONSE_HEADER = "PayPal-Mock-Response";

/**
 * The header the Explorer's Server Action names the scenario in, on its
 * loopback hop to the recording proxy. PayPal Emulator's own: the proxy records it
 * and forwards only FORWARD_REQUEST_HEADERS (lib/proxy-headers.ts), which
 * this is not, so PayPal never sees it.
 */
export const SCENARIO_HEADER = "x-paypal-emulator-scenario";

/** The Explorer operation PayPal documents its card-testing values on. */
export const CREATE_ORDER_OPERATION = "POST /v2/checkout/orders";

const CARD_TESTING = "https://developer.paypal.com/tools/sandbox/card-testing/";
const THREE_DS_TESTING =
  "https://developer.paypal.com/v5/expanded/3d-secure/test-scenarios";
const NEGATIVE_TESTING =
  "https://developer.paypal.com/tools/sandbox/negative-testing/request-headers/";

/**
 * Each negative-testing operation as the Explorer's catalog names it. The
 * path parameters are spelled the way PayPal's published documents spell
 * them, which is why this is a table and not a rewrite of the emulator's
 * `{id}` routes; tests/unit/sandbox-scenarios.test.ts checks every entry
 * against the catalog and against the emulator's route for it.
 */
export const MOCK_OPERATION_EXPLORER_ID: Record<MockOperation, string> = {
  "orders.create": CREATE_ORDER_OPERATION,
  "orders.get": "GET /v2/checkout/orders/{id}",
  "orders.patch": "PATCH /v2/checkout/orders/{id}",
  "orders.authorize": "POST /v2/checkout/orders/{id}/authorize",
  "orders.capture": "POST /v2/checkout/orders/{id}/capture",
  "payments.authorizations.get":
    "GET /v2/payments/authorizations/{authorization_id}",
  "payments.authorizations.capture":
    "POST /v2/payments/authorizations/{authorization_id}/capture",
  "payments.authorizations.void":
    "POST /v2/payments/authorizations/{authorization_id}/void",
  "payments.captures.get": "GET /v2/payments/captures/{capture_id}",
  "payments.captures.refund": "POST /v2/payments/captures/{capture_id}/refund",
  "payments.refunds.get": "GET /v2/payments/refunds/{refund_id}",
};

/**
 * A future expiry, which is all PayPal asks of a test card ("any future
 * date", card-testing page). Derived rather than a fixed year so the
 * scenarios never age into an expired card.
 *
 * It is a fill-in (`CARD_FILL`), never part of a scenario's `body`: any
 * future month runs the same test, and this value is computed on whichever
 * clock loaded the module, so a server and a browser that straddle a new
 * year would otherwise disagree about a request neither of them changed.
 */
const TEST_EXPIRY = `${new Date().getUTCFullYear() + 3}-12`;

/**
 * The amount a card scenario fills in when the draft has none. Whole units
 * on purpose: the emulator's magic amounts select a failure by the cents
 * (lib/emulator/scenario-cents.ts), and `.00` selects none.
 */
const DEFAULT_PURCHASE_UNITS = [
  { amount: { currency_code: "USD", value: "10.00" } },
];

/**
 * What every card scenario fills in where the draft has nothing: an amount,
 * and the expiry the card `body` leaves out. `applyScenario` writes `body`
 * first, so the expiry always lands on the card it just replaced.
 */
const CARD_FILL = {
  purchase_units: DEFAULT_PURCHASE_UNITS,
  payment_source: { card: { expiry: TEST_EXPIRY } },
};

/** The approved card a rejection trigger rides on. */
const DECLINE_CARD = "4012888888881881";

function cardBody(card: {
  number: string;
  name?: string;
  sca?: boolean;
}): Record<string, unknown> {
  return {
    // Card testing is the single-step flow: the money moves in the create
    // call, which is what makes the processor's verdict readable there.
    intent: "CAPTURE",
    payment_source: {
      card: {
        number: card.number,
        ...(card.name ? { name: card.name } : {}),
        // PayPal runs 3D Secure when the request asks for it; SCA_ALWAYS is
        // the documented way to reach every test case, frictionless or not.
        ...(card.sca
          ? { attributes: { verification: { method: "SCA_ALWAYS" } } }
          : {}),
      },
    },
  };
}

function brandLabel(card: TestCard): string {
  return card.brand
    .split("_")
    .map((word) => word.charAt(0) + word.slice(1).toLowerCase())
    .join(" ");
}

/** `authentication_result` as the order reports it, in one line. */
function authenticationLine(outcome: ThreeDSecureOutcome): string {
  return (
    `authentication_result.liability_shift ${outcome.liabilityShift}, ` +
    `three_d_secure.enrollment_status ${outcome.enrollmentStatus}` +
    (outcome.authenticationStatus
      ? `, three_d_secure.authentication_status ${outcome.authenticationStatus}`
      : ", and no authentication_status because the lookup never reached the issuer")
  );
}

const CARD_SCENARIOS: SandboxScenario[] = SUCCESS_TEST_CARDS.map((card) => ({
  id: `card-${card.number}`,
  kind: "card",
  label: `Approved ${brandLabel(card)} card`,
  operations: [CREATE_ORDER_OPERATION],
  expected:
    "201 with the order COMPLETED and its capture COMPLETED, charged in the create call.",
  source: CARD_TESTING,
  body: cardBody({ number: card.number }),
  fill: CARD_FILL,
}));

const DECLINE_SCENARIOS: SandboxScenario[] = REJECTION_TRIGGERS.map(
  (trigger) => ({
    id: `decline-${trigger.trigger}`,
    kind: "decline",
    label: trigger.label,
    operations: [CREATE_ORDER_OPERATION],
    expected:
      "201 with the order COMPLETED but its capture DECLINED: " +
      `processor_response.response_code ${trigger.responseCode} ` +
      `(${trigger.meaning}), avs_code ${REJECTED_AVS_CODE}, ` +
      `cvv_code ${REJECTED_CVV_CODE}.` +
      (trigger.retryable ? "" : " PayPal says not to retry the same card."),
    source: CARD_TESTING,
    body: cardBody({ number: DECLINE_CARD, name: trigger.trigger }),
    fill: CARD_FILL,
  }),
);

const THREE_DS_SCENARIOS: SandboxScenario[] = THREE_DS_TEST_CARDS.flatMap(
  (card) =>
    card.threeDSecure
      ? [
          {
            id: `3ds-${card.number}`,
            kind: "three-d-secure" as const,
            label: `${card.scenario} (${brandLabel(card)})`,
            operations: [CREATE_ORDER_OPERATION],
            expected: card.threeDSecure.challenge
              ? "201 with the order PAYER_ACTION_REQUIRED and a payer-action link. " +
                `Once the buyer authenticates, the order reads ${authenticationLine(card.threeDSecure)}.`
              : `201 with the card already authenticated: ${authenticationLine(card.threeDSecure)}.`,
            source: THREE_DS_TESTING,
            body: cardBody({ number: card.number, sca: true }),
            fill: CARD_FILL,
          },
        ]
      : [],
);

const NEGATIVE_TESTING_SCENARIOS: SandboxScenario[] = Object.entries(
  MOCK_CODES,
).map(([code, entry]) => ({
  id: `mock-${code}`,
  kind: "negative-testing",
  label: code,
  operations: entry.operations.map(
    (operation) => MOCK_OPERATION_EXPLORER_ID[operation],
  ),
  // Only the code and status: the emulator's description of a code that
  // shares a magic amount carries PayPal Emulator's own "Simulated:" note, which is
  // not what PayPal's sandbox says. The request is still checked against
  // the published contract first, in both places, so a malformed one earns
  // its real 400 instead.
  expected: `HTTP ${mockCodeStatus(entry)} naming ${code}.`,
  source: NEGATIVE_TESTING,
  mockCode: code,
}));

/** Every scenario, in picker order. */
export const SANDBOX_SCENARIOS: readonly SandboxScenario[] = [
  ...CARD_SCENARIOS,
  ...DECLINE_SCENARIOS,
  ...THREE_DS_SCENARIOS,
  ...NEGATIVE_TESTING_SCENARIOS,
];

/** The scenarios above, keyed by id: the lookup every helper below does. */
const BY_ID: Record<string, SandboxScenario> = Object.fromEntries(
  SANDBOX_SCENARIOS.map((scenario) => [scenario.id, scenario]),
);

/**
 * The scenario with this id, or null for any other string. Own keys only:
 * the id arrives from a browser and from a request header, and `constructor`
 * is not a scenario.
 */
export function scenarioById(id: string): SandboxScenario | null {
  return Object.hasOwn(BY_ID, id) ? (BY_ID[id] ?? null) : null;
}

/** The scenarios PayPal documents for one Explorer operation. */
export function scenariosFor(operationId: string): SandboxScenario[] {
  return SANDBOX_SCENARIOS.filter((scenario) =>
    scenario.operations.includes(operationId),
  );
}

/**
 * The scenario `id` names, if PayPal documents it for `operationId`. The one
 * check every surface makes, so an unsupported pairing is refused the same
 * way wherever it arrives from.
 */
export function scenarioForOperation(
  id: string,
  operationId: string,
): SandboxScenario | null {
  const scenario = scenarioById(id);
  return scenario?.operations.includes(operationId) ? scenario : null;
}

/**
 * The operation of `scenario` a recorded call addressed, or null when the
 * call was to an endpoint the scenario does not apply to. `path` is the
 * request path without its query, as the proxy records it.
 */
export function scenarioOperationFor(
  scenario: SandboxScenario,
  method: string,
  path: string,
): string | null {
  const segments = path.replace(/^\/+/, "").split("/");
  return (
    scenario.operations.find((operationId) => {
      const [templateMethod, template] = operationId.split(" ");
      if (templateMethod !== method.toUpperCase() || !template) return false;
      const parts = template.replace(/^\/+/, "").split("/");
      return (
        parts.length === segments.length &&
        parts.every((part, index) =>
          part.startsWith("{")
            ? (segments[index] ?? "") !== ""
            : part === segments[index],
        )
      );
    }) ?? null
  );
}

/** True when `value` holds nothing but empty strings, arrays and objects. */
function isBlank(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return true;
  if (Array.isArray(value)) return value.every(isBlank);
  if (typeof value === "object") return Object.values(value).every(isBlank);
  return false;
}

/**
 * `fill` written into `current` leaf by leaf, each leaf only where the draft
 * has nothing yet: a draft with `currency_code` typed and `value` empty keeps
 * its currency and gains the value, which is what the picker lists. A member
 * shaped differently from the fill (text where the fill has an object) is the
 * developer's, and stays as it is.
 */
function fillBlanks(current: unknown, fill: unknown): unknown {
  if (isBlank(current)) return structuredClone(fill);
  if (Array.isArray(fill)) {
    if (!Array.isArray(current)) return current;
    const next: unknown[] = [...current];
    fill.forEach((value, index) => {
      next[index] = fillBlanks(current[index], value);
    });
    return next;
  }
  if (fill !== null && typeof fill === "object") {
    if (current === null || typeof current !== "object") return current;
    if (Array.isArray(current)) return current;
    const next: Record<string, unknown> = { ...current };
    for (const [key, value] of Object.entries(fill)) {
      next[key] = fillBlanks(next[key], value);
    }
    return next;
  }
  return current;
}

/**
 * The draft with `scenario`'s values written in: its body members replaced,
 * then its fill-ins set leaf by leaf where the draft has nothing, and the
 * negative-testing header set or removed. Body before fill, so a fill-in
 * under a replaced member (the card's expiry) lands on the new member
 * rather than being wiped by it.
 *
 * The header is REMOVED by every scenario that does not send one, because
 * PayPal answers the mocked error ahead of anything in the body: a decline
 * inserted after a mocked 500 would otherwise never be tested.
 */
export function applyScenario(
  scenario: SandboxScenario,
  draft: { body: unknown; headers: Readonly<Record<string, string>> },
): { body: unknown; headers: Record<string, string> } {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(draft.headers)) {
    if (name.toLowerCase() !== MOCK_RESPONSE_HEADER.toLowerCase()) {
      headers[name] = value;
    }
  }
  if (scenario.mockCode) {
    headers[MOCK_RESPONSE_HEADER] = JSON.stringify({
      mock_application_codes: scenario.mockCode,
    });
  }

  if (!scenario.body && !scenario.fill) return { body: draft.body, headers };

  const current =
    draft.body && typeof draft.body === "object" && !Array.isArray(draft.body)
      ? (draft.body as Record<string, unknown>)
      : {};
  const body: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(scenario.body ?? {})) {
    body[key] = structuredClone(value);
  }
  for (const [key, value] of Object.entries(scenario.fill ?? {})) {
    body[key] = fillBlanks(body[key], value);
  }
  return { body, headers };
}

/** One value a scenario writes, as the picker lists it before insertion. */
export interface ScenarioValue {
  /** A body field (`payment_source.card.number`) or a header name. */
  field: string;
  value: string;
  /**
   * True for a fill-in: written only where the draft has nothing, except
   * under a member `body` replaces, where it is written every time (see
   * `SandboxScenario.fill`).
   */
  onlyIfBlank: boolean;
}

/** Every leaf of `value`, keyed by its dotted path under `prefix`. */
function leaves(
  prefix: string,
  value: unknown,
  onlyIfBlank: boolean,
): ScenarioValue[] {
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([key, child]) =>
      leaves(
        Array.isArray(value) ? `${prefix}[${key}]` : `${prefix}.${key}`,
        child,
        onlyIfBlank,
      ),
    );
  }
  return [{ field: prefix, value: String(value), onlyIfBlank }];
}

/**
 * What inserting `scenario` writes, field by field, so the developer reads
 * every value before it lands in the draft rather than discovering it there.
 */
export function scenarioValues(scenario: SandboxScenario): ScenarioValue[] {
  return [
    ...Object.entries(scenario.body ?? {}).flatMap(([key, value]) =>
      leaves(key, value, false),
    ),
    ...Object.entries(scenario.fill ?? {}).flatMap(([key, value]) =>
      leaves(key, value, true),
    ),
    ...(scenario.mockCode
      ? [
          {
            field: MOCK_RESPONSE_HEADER,
            value: JSON.stringify({
              mock_application_codes: scenario.mockCode,
            }),
            onlyIfBlank: false,
          },
        ]
      : []),
  ];
}

/**
 * The leaves of `expected` that `actual` does not carry with the same value,
 * named as `leaves` names them. A subset test, not equality: whatever
 * `actual` holds beside them is not asked about.
 */
function missingLeaves(
  prefix: string,
  expected: unknown,
  actual: unknown,
): string[] {
  if (expected === null || typeof expected !== "object") {
    return Object.is(expected, actual) ? [] : [prefix];
  }
  const here =
    actual !== null &&
    typeof actual === "object" &&
    Array.isArray(actual) === Array.isArray(expected)
      ? (actual as Record<string, unknown>)
      : {};
  return Object.entries(expected).flatMap(([key, child]) =>
    missingLeaves(
      Array.isArray(expected) ? `${prefix}[${key}]` : `${prefix}.${key}`,
      child,
      Object.hasOwn(here, key) ? here[key] : undefined,
    ),
  );
}

/**
 * The values inserting `scenario` wrote that `draft` no longer carries,
 * named as `scenarioValues` lists them; empty while the request still runs
 * the scenario.
 *
 * `body` members and the mock header are what make the request this
 * scenario, so each must still be there unchanged: a card name edited away
 * from its trigger, a body replaced by an example, or a cleared
 * `PayPal-Mock-Response` would otherwise be recorded as a test that was
 * never run. `fill` is the developer's to change (another amount, another
 * future expiry), and so is anything they add beside the inserted values.
 * A scenario that sends no mock header is changed by one, for the reason
 * `applyScenario` removes it: PayPal answers the mocked error ahead of the
 * body. The header is read as the emulator reads it, so a value it would
 * ignore counts as absent.
 */
export function changedScenarioValues(
  scenario: SandboxScenario,
  draft: { body: unknown; headers: Readonly<Record<string, string>> },
): string[] {
  const current =
    draft.body && typeof draft.body === "object" && !Array.isArray(draft.body)
      ? (draft.body as Record<string, unknown>)
      : {};
  const changed = Object.entries(scenario.body ?? {}).flatMap(([key, value]) =>
    missingLeaves(
      key,
      value,
      Object.hasOwn(current, key) ? current[key] : undefined,
    ),
  );
  const header = Object.entries(draft.headers).find(
    ([name]) => name.toLowerCase() === MOCK_RESPONSE_HEADER.toLowerCase(),
  )?.[1];
  if (mockApplicationCode(header) !== (scenario.mockCode ?? null)) {
    changed.push(MOCK_RESPONSE_HEADER);
  }
  return changed;
}
