/**
 * The API Explorer's sandbox test scenarios (lib/sandbox-scenarios.ts, #351).
 *
 * Three promises are held here. A scenario is offered only on the endpoints
 * PayPal documents it for, and refused everywhere else. Inserting one writes
 * exactly the values that produce it, including taking away what would mask
 * it. And the answer it states BEFORE the call is the answer the emulator
 * sends: every card, decline and 3D Secure scenario is sent through the
 * emulator's router, and every negative-testing scenario through its
 * `PayPal-Mock-Response` hook, because "the emulator answers this offline"
 * is the claim the Explorer prints beside each one.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { CATALOG_INDEX } from "@/lib/explorer/catalog";
import { mockResponseFailure } from "@/lib/emulator/failures";
import {
  MOCK_CODES,
  mockCodeStatus,
  mockOperationFor,
  type MockOperation,
} from "@/lib/emulator/mock-codes";
import {
  asObject,
  type EmulatorResponse,
  type Json,
} from "@/lib/emulator/wire";
import {
  applyScenario,
  changedScenarioValues,
  CREATE_ORDER_OPERATION,
  MOCK_OPERATION_EXPLORER_ID,
  MOCK_RESPONSE_HEADER,
  SANDBOX_SCENARIOS,
  scenarioById,
  scenarioForOperation,
  scenarioOperationFor,
  scenariosFor,
  scenarioValues,
  type SandboxScenario,
} from "@/lib/sandbox-scenarios";
import {
  REJECTED_AVS_CODE,
  REJECTED_CVV_CODE,
  REJECTION_TRIGGERS,
  testCardFor,
} from "@/lib/test-cards";
import type * as RouterModule from "@/lib/emulator/handlers/router";

// Creating an order writes to the store, so the file runs against a
// throwaway offline data dir rather than the developer's own.
tempDataDir("sandbox-scenarios", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let router: typeof RouterModule;

beforeAll(async () => {
  // Deferred, not a static import: the temp data dir above has to be in
  // place before the router can reach a store path, the convention every
  // store-backed unit file here follows.
  router = await import("@/lib/emulator/handlers/router");
});

/** An Explorer path template with every `{parameter}` filled in. */
function concretePath(operationId: string): [method: string, path: string] {
  const [method = "", template = ""] = operationId.split(" ");
  return [method, template.replace(/\{[^}]+\}/g, "ID-1")];
}

function scenario(id: string): SandboxScenario {
  const found = scenarioById(id);
  if (!found) throw new Error(`no scenario ${id}`);
  return found;
}

/** The first capture of the first purchase unit, as an order reports it. */
function firstCapture(order: Record<string, unknown>): Record<string, unknown> {
  const units = order.purchase_units as Array<Record<string, unknown>>;
  const payments = asObject(units[0]?.payments);
  return asObject((payments.captures as Json[] | undefined)?.[0]);
}

describe("where a scenario applies", () => {
  it("maps every negative-testing operation to a published operation the emulator routes the same way", () => {
    for (const [operation, operationId] of Object.entries(
      MOCK_OPERATION_EXPLORER_ID,
    )) {
      expect(
        CATALOG_INDEX.operations.some((entry) => entry.id === operationId),
        operationId,
      ).toBe(true);
      const [method, path] = concretePath(operationId);
      expect(
        mockOperationFor(method, path.replace(/^\//, "").split("/")),
        operationId,
      ).toBe(operation as MockOperation);
    }
  });

  it("offers card, decline and 3D Secure values on create order only", () => {
    const create = scenariosFor(CREATE_ORDER_OPERATION).map(
      (entry) => entry.kind,
    );
    expect(create).toEqual(
      expect.arrayContaining([
        "card",
        "decline",
        "three-d-secure",
        "negative-testing",
      ]),
    );
    const capture = scenariosFor("POST /v2/checkout/orders/{id}/capture");
    expect(capture.length).toBeGreaterThan(0);
    expect(capture.every((entry) => entry.kind === "negative-testing")).toBe(
      true,
    );
  });

  it("offers nothing on an endpoint PayPal documents no test values for", () => {
    expect(scenariosFor("POST /v1/billing/subscriptions")).toEqual([]);
  });

  it("refuses a pairing PayPal does not document, and an id that is no scenario", () => {
    expect(
      scenarioForOperation(
        "decline-CCREJECT-IF",
        "POST /v2/checkout/orders/{id}/capture",
      ),
    ).toBeNull();
    // A real code, on the one Orders endpoint PayPal does not list it for.
    expect(
      scenarioForOperation(
        "mock-ORDER_ALREADY_CAPTURED",
        "POST /v2/checkout/orders/{id}/authorize",
      ),
    ).toBeNull();
    expect(
      scenarioForOperation(
        "mock-ORDER_ALREADY_CAPTURED",
        "POST /v2/checkout/orders/{id}/capture",
      )?.id,
    ).toBe("mock-ORDER_ALREADY_CAPTURED");
    // Inherited keys are not scenarios: the id arrives from a browser.
    expect(scenarioById("constructor")).toBeNull();
    expect(scenarioById("")).toBeNull();
  });

  it("gives every scenario a unique id and a PayPal source", () => {
    const ids = SANDBOX_SCENARIOS.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const entry of SANDBOX_SCENARIOS) {
      expect(entry.source, entry.id).toMatch(
        /^https:\/\/developer\.paypal\.com\//,
      );
      expect(entry.operations.length, entry.id).toBeGreaterThan(0);
    }
  });
});

describe("scenarioOperationFor", () => {
  const refused = scenario("mock-INSTRUMENT_DECLINED");

  it("finds the operation a recorded call addressed, ids and all", () => {
    expect(
      scenarioOperationFor(
        refused,
        "POST",
        "/v2/checkout/orders/ORD-9/capture",
      ),
    ).toBe("POST /v2/checkout/orders/{id}/capture");
    expect(
      scenarioOperationFor(
        refused,
        "post",
        "/v2/payments/authorizations/AUTH-1/capture",
      ),
    ).toBe("POST /v2/payments/authorizations/{authorization_id}/capture");
  });

  it("refuses a call the scenario does not apply to", () => {
    // Right path, wrong method; one segment short; an empty id.
    expect(
      scenarioOperationFor(refused, "GET", "/v2/checkout/orders/ORD-9"),
    ).toBeNull();
    expect(
      scenarioOperationFor(refused, "POST", "/v2/checkout/orders/ORD-9"),
    ).toBeNull();
    expect(
      scenarioOperationFor(refused, "POST", "/v2/checkout/orders//capture"),
    ).toBeNull();
  });
});

describe("applyScenario", () => {
  const seeded = {
    intent: "",
    purchase_units: [{ amount: { currency_code: "", value: "" } }],
  };

  it("replaces the instrument whole, so a previous scenario's 3D Secure request cannot turn a decline into a challenge", () => {
    const threeDs = applyScenario(scenario("3ds-4868719166101368"), {
      body: seeded,
      headers: {},
    });
    const decline = applyScenario(scenario("decline-CCREJECT-IF"), threeDs);
    expect(asObject(decline.body).payment_source).toEqual({
      card: {
        number: "4012888888881881",
        expiry: expect.stringMatching(/^\d{4}-12$/),
        name: "CCREJECT-IF",
      },
    });
    expect(asObject(decline.body).intent).toBe("CAPTURE");
  });

  it("writes the card's expiry onto the card it replaced, whatever expiry the draft held", () => {
    // Body before fill: the replace drops the old card, expiry and all, and
    // the fill-in then finds the expiry blank and writes it.
    for (const expiry of [undefined, "", "2020-01", "2099-06"]) {
      const inserted = applyScenario(scenario("card-4012888888881881"), {
        body: {
          ...seeded,
          payment_source: { card: { number: "1", expiry } },
        },
        headers: {},
      });
      expect(
        asObject(asObject(asObject(inserted.body).payment_source).card).expiry,
        String(expiry),
      ).toMatch(/^\d{4}-12$/);
    }
    expect(
      scenarioValues(scenario("card-4012888888881881")).find(
        (value) => value.field === "payment_source.card.expiry",
      )?.onlyIfBlank,
    ).toBe(true);
  });

  it("fills an amount the draft left blank, and keeps one the developer typed", () => {
    const blank = applyScenario(scenario("card-4012888888881881"), {
      body: seeded,
      headers: {},
    });
    expect(asObject(blank.body).purchase_units).toEqual([
      { amount: { currency_code: "USD", value: "10.00" } },
    ]);

    const typed = [{ amount: { currency_code: "EUR", value: "42.00" } }];
    const kept = applyScenario(scenario("card-4012888888881881"), {
      body: { ...seeded, purchase_units: typed },
      headers: {},
    });
    expect(asObject(kept.body).purchase_units).toEqual(typed);

    // One keystroke into the seeded form: the picker lists each leaf as
    // "only if the request has none yet", so the typed currency stays and
    // the empty value is filled.
    const halfBuilt = applyScenario(scenario("card-4012888888881881"), {
      body: {
        ...seeded,
        purchase_units: [{ amount: { currency_code: "EUR", value: "" } }],
      },
      headers: {},
    });
    expect(asObject(halfBuilt.body).purchase_units).toEqual([
      { amount: { currency_code: "EUR", value: "10.00" } },
    ]);
  });

  it("sets the negative-testing header as PayPal spells it, and leaves the body alone", () => {
    const body = { intent: "AUTHORIZE" };
    const mocked = applyScenario(scenario("mock-INSTRUMENT_DECLINED"), {
      body,
      headers: { "PayPal-Request-Id": "paypal-emulator-1" },
    });
    expect(mocked.body).toBe(body);
    expect(mocked.headers).toEqual({
      "PayPal-Request-Id": "paypal-emulator-1",
      [MOCK_RESPONSE_HEADER]:
        '{"mock_application_codes":"INSTRUMENT_DECLINED"}',
    });
  });

  it("takes the header away again for a scenario that sends none, however it was spelled", () => {
    const card = applyScenario(scenario("card-4012888888881881"), {
      body: seeded,
      headers: {
        "paypal-mock-response": '{"mock_application_codes":"PAYMENT_DENIED"}',
        "PayPal-Request-Id": "paypal-emulator-1",
      },
    });
    expect(card.headers).toEqual({ "PayPal-Request-Id": "paypal-emulator-1" });
  });
});

describe("changedScenarioValues", () => {
  const seeded = {
    intent: "",
    purchase_units: [{ amount: { currency_code: "", value: "" } }],
  };

  it("finds nothing changed in every scenario's own insertion, nor beside it", () => {
    for (const entry of SANDBOX_SCENARIOS) {
      const inserted = applyScenario(entry, { body: seeded, headers: {} });
      expect(changedScenarioValues(entry, inserted), entry.id).toEqual([]);
    }

    // Additions and fill-ins are the developer's: a billing address beside
    // the card, another amount, an idempotency key, a reformatted header.
    const decline = scenario("decline-CCREJECT-IF");
    const inserted = applyScenario(decline, { body: seeded, headers: {} });
    const body = asObject(inserted.body);
    const card = asObject(asObject(body.payment_source).card);
    expect(
      changedScenarioValues(decline, {
        body: {
          ...body,
          purchase_units: [{ amount: { currency_code: "EUR", value: "1.00" } }],
          payment_source: {
            card: { ...card, billing_address: { country_code: "US" } },
          },
        },
        headers: { "PayPal-Request-Id": "paypal-emulator-1" },
      }),
    ).toEqual([]);
    expect(
      changedScenarioValues(scenario("mock-INSTRUMENT_DECLINED"), {
        body: undefined,
        headers: {
          "paypal-mock-response":
            '{ "mock_application_codes": "INSTRUMENT_DECLINED" }',
        },
      }),
    ).toEqual([]);
  });

  it("does not ask about the expiry: any future month runs the same test, and another clock may compute another year", () => {
    const decline = scenario("decline-CCREJECT-IF");
    const inserted = applyScenario(decline, { body: seeded, headers: {} });
    const body = asObject(inserted.body);
    const card = asObject(asObject(body.payment_source).card);
    // A browser that loaded the module a year after the server computes the
    // next year; a developer may type any other future month.
    for (const expiry of [
      "2030-01",
      `${Number(String(card.expiry).slice(0, 4)) + 1}-12`,
    ]) {
      expect(
        changedScenarioValues(decline, {
          body: { ...body, payment_source: { card: { ...card, expiry } } },
          headers: {},
        }),
        expiry,
      ).toEqual([]);
    }
  });

  it("names an inserted body value that was edited, removed, or replaced by another body", () => {
    const decline = scenario("decline-CCREJECT-IF");
    const inserted = applyScenario(decline, { body: seeded, headers: {} });
    const body = asObject(inserted.body);
    const card = asObject(asObject(body.payment_source).card);

    expect(
      changedScenarioValues(decline, {
        body: { ...body, payment_source: { card: { ...card, name: "Ada" } } },
        headers: {},
      }),
    ).toEqual(["payment_source.card.name"]);
    const noIntent = Object.fromEntries(
      Object.entries(body).filter(([key]) => key !== "intent"),
    );
    expect(
      changedScenarioValues(decline, { body: noIntent, headers: {} }),
    ).toEqual(["intent"]);
    // Load example replaces the whole body; an emptied textarea has none.
    for (const replaced of [seeded, undefined, "not an object"]) {
      expect(
        changedScenarioValues(decline, { body: replaced, headers: {} }),
      ).toEqual([
        "intent",
        "payment_source.card.number",
        "payment_source.card.name",
      ]);
    }
  });

  it("names the mock header when it was cleared, changed, or added to a scenario that sends none", () => {
    const mocked = scenario("mock-INSTRUMENT_DECLINED");
    const cleared: Record<string, string>[] = [
      {},
      { [MOCK_RESPONSE_HEADER]: "" },
      { [MOCK_RESPONSE_HEADER]: '{"mock_application_codes":"PAYMENT_DENIED"}' },
      { [MOCK_RESPONSE_HEADER]: "INSTRUMENT_DECLINED" },
    ];
    for (const headers of cleared) {
      expect(
        changedScenarioValues(mocked, { body: undefined, headers }),
        JSON.stringify(headers),
      ).toEqual([MOCK_RESPONSE_HEADER]);
    }

    // A mocked error answers before the card is read, so a decline that
    // carries one no longer tests the decline.
    const decline = scenario("decline-CCREJECT-IF");
    const inserted = applyScenario(decline, { body: seeded, headers: {} });
    expect(
      changedScenarioValues(decline, {
        body: inserted.body,
        headers: {
          "paypal-mock-response": '{"mock_application_codes":"PAYMENT_DENIED"}',
        },
      }),
    ).toEqual([MOCK_RESPONSE_HEADER]);
  });
});

describe("the answer each scenario promises is the emulator's answer", () => {
  async function createOrder(
    entry: SandboxScenario,
  ): Promise<EmulatorResponse> {
    const { body } = applyScenario(entry, {
      body: {
        intent: "",
        purchase_units: [{ amount: { currency_code: "", value: "" } }],
      },
      headers: {},
    });
    return router.handleEmulatorRequest(
      "POST",
      ["v2", "checkout", "orders"],
      body as Json,
    );
  }

  const cardScenarios = SANDBOX_SCENARIOS.filter(
    (entry) => entry.kind === "card",
  );
  it.each(cardScenarios.map((entry) => [entry.id, entry] as const))(
    "%s is charged in the create call",
    async (_id, entry) => {
      const answer = await createOrder(entry);
      expect(answer.status).toBe(201);
      const order = asObject(answer.body);
      expect(order.status).toBe("COMPLETED");
      expect(firstCapture(order).status).toBe("COMPLETED");
      expect(entry.expected).toContain("capture COMPLETED");
    },
  );

  it.each(
    REJECTION_TRIGGERS.map((trigger) => [trigger.trigger, trigger] as const),
  )(
    "%s declines the capture with its own processor response",
    async (_trigger, trigger) => {
      const entry = scenario(`decline-${trigger.trigger}`);
      const answer = await createOrder(entry);
      expect(answer.status).toBe(201);
      const order = asObject(answer.body);
      expect(order.status).toBe("COMPLETED");
      const capture = firstCapture(order);
      expect(capture.status).toBe("DECLINED");
      expect(capture.processor_response).toEqual({
        avs_code: REJECTED_AVS_CODE,
        cvv_code: REJECTED_CVV_CODE,
        response_code: trigger.responseCode,
      });
      expect(entry.expected).toContain(trigger.responseCode);
      expect(entry.expected).toContain("DECLINED");
    },
  );

  const threeDsScenarios = SANDBOX_SCENARIOS.filter(
    (entry) => entry.kind === "three-d-secure",
  );
  it.each(threeDsScenarios.map((entry) => [entry.id, entry] as const))(
    "%s reports the authentication result PayPal's table gives it",
    async (_id, entry) => {
      const card = asObject(asObject(entry.body?.payment_source).card);
      const outcome = testCardFor(String(card.number))?.threeDSecure;
      if (!outcome) throw new Error(`${entry.id} is not a 3D Secure card`);

      const answer = await createOrder(entry);
      expect(answer.status).toBe(201);
      const order = asObject(answer.body);
      expect(entry.expected).toContain(
        `liability_shift ${outcome.liabilityShift}`,
      );
      expect(entry.expected).toContain(
        `enrollment_status ${outcome.enrollmentStatus}`,
      );

      if (outcome.challenge) {
        // The result only exists once the buyer has authenticated, so the
        // create call promises the challenge and nothing more.
        expect(order.status).toBe("PAYER_ACTION_REQUIRED");
        const links = order.links as Array<{ rel: string }>;
        expect(links.map((link) => link.rel)).toContain("payer-action");
        expect(entry.expected).toContain("PAYER_ACTION_REQUIRED");
        return;
      }
      const result = asObject(
        asObject(asObject(order.payment_source).card).authentication_result,
      );
      expect(result.liability_shift).toBe(outcome.liabilityShift);
      expect(asObject(result.three_d_secure)).toEqual({
        enrollment_status: outcome.enrollmentStatus,
        ...(outcome.authenticationStatus
          ? { authentication_status: outcome.authenticationStatus }
          : {}),
      });
    },
  );

  it("answers every negative-testing scenario with its stated status, on every endpoint it is offered on", () => {
    const negative = SANDBOX_SCENARIOS.filter(
      (entry) => entry.kind === "negative-testing",
    );
    expect(negative).toHaveLength(Object.keys(MOCK_CODES).length);
    for (const [code, mock] of Object.entries(MOCK_CODES)) {
      const entry = scenario(`mock-${code}`);
      const status = mockCodeStatus(mock);
      expect(entry.expected).toContain(`HTTP ${status}`);
      const { headers } = applyScenario(entry, { body: {}, headers: {} });
      for (const operationId of entry.operations) {
        const [method, path] = concretePath(operationId);
        const answer = mockResponseFailure(
          method,
          path.replace(/^\//, "").split("/"),
          new Headers(headers),
        );
        expect(answer?.status, `${code} on ${operationId}`).toBe(status);
      }
    }
  });
});
