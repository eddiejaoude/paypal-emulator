/**
 * The saved-workflow format and its pure half (lib/workflow.ts, #361).
 *
 * Most rows here are refusals, because the format is a boundary: a
 * definition arrives pasted into an editor or imported from another machine,
 * and the rules the acceptance criteria rest on (no live PayPal, no
 * credential in a variable, every `{{variable}}` defined before it is read)
 * are enforced by the parse as much as by the runner.
 */
import { describe, expect, it } from "vitest";
import {
  approvalUrlProblem,
  checkoutExampleWorkflow,
  evaluateSyncAssertion,
  extractValue,
  jsonEqual,
  MAX_DEFINITION_CHARS,
  MAX_PATTERN_CHARS,
  MAX_STEPS,
  parseResponseJson,
  parseWorkflowDefinition,
  parseWorkflowText,
  renderJson,
  renderTemplate,
  resolvePointer,
  stepPathProblem,
  workflowText,
  type Extraction,
  type StepResponse,
} from "@/lib/workflow";

/** A one-step definition, with the step's fields overridden. */
function withStep(step: Record<string, unknown>): Record<string, unknown> {
  return {
    format: "paypal-emulator-workflow",
    version: 1,
    name: "Test",
    steps: [
      {
        kind: "request",
        name: "Create order",
        method: "POST",
        path: "/v2/checkout/orders",
        ...step,
      },
    ],
  };
}

function errorsOf(raw: unknown, eventTypes?: string[]): string[] {
  const parsed = parseWorkflowDefinition(raw, eventTypes ? { eventTypes } : {});
  return parsed.ok ? [] : parsed.errors;
}

describe("parseWorkflowDefinition", () => {
  it("accepts the checkout example, and it round-trips through its text", () => {
    const example = checkoutExampleWorkflow();
    const parsed = parseWorkflowText(workflowText(example), {
      eventTypes: ["PAYMENT.CAPTURE.COMPLETED"],
    });
    expect(parsed).toEqual({ ok: true, workflow: example });
    expect(example.steps.map((step) => step.kind)).toEqual([
      "request",
      "approval",
      "request",
      "request",
    ]);
  });

  it("refuses a path that is a URL, which is how a step would reach live PayPal", () => {
    const live = ["https://api-m", "paypal", "com/v2/checkout/orders"].join(
      ".",
    );
    for (const path of [live, "//evil.example/v2/orders", "/v2/../v1/x"]) {
      expect(errorsOf(withStep({ path })).join(" ")).toMatch(
        /not a path under PayPal Emulator's proxy/,
      );
    }
  });

  it("refuses the token exchange as a step", () => {
    expect(errorsOf(withStep({ path: "/v1/oauth2/token" })).join(" ")).toMatch(
      /cannot be a step: PayPal Emulator mints the bearer token/,
    );
  });

  it("refuses Authorization and any header outside the allow-list", () => {
    expect(
      errorsOf(withStep({ headers: { Authorization: "Bearer x" } })).join(" "),
    ).toMatch(/not a header a step may set/);
    expect(
      errorsOf(withStep({ headers: { "X-Custom": "1" } })).join(" "),
    ).toMatch(/not a header a step may set/);
  });

  it("normalises an allowed header to PayPal's spelling", () => {
    const parsed = parseWorkflowDefinition(
      withStep({ headers: { prefer: "return=representation" } }),
    );
    expect(parsed.ok && parsed.workflow.steps[0]).toMatchObject({
      headers: { Prefer: "return=representation" },
    });
  });

  it("refuses a header value with a control character around the placeholder", () => {
    expect(
      errorsOf(withStep({ headers: { Prefer: "a\u0001{{run.id}}" } })).join(
        " ",
      ),
    ).toMatch(/control character/);
  });

  it("refuses a body on a GET", () => {
    expect(
      errorsOf(withStep({ method: "GET", body: { a: 1 } })).join(" "),
    ).toMatch(/GET request carries no body/);
  });

  it("names a variable no earlier step extracts", () => {
    const errors = errorsOf(
      withStep({ path: "/v2/checkout/orders/{{order_id}}" }),
    );
    expect(errors).toEqual([
      expect.stringContaining(
        "Step 1 (Create order) uses {{order_id}}, which no earlier step extracts",
      ),
    ]);
  });

  it("lets an assertion read what its own step extracted, but not a request", () => {
    const ok = withStep({
      extract: [{ variable: "order_id", from: "json", pointer: "/id" }],
      assert: [
        {
          kind: "webhook",
          eventType: "CHECKOUT.ORDER.APPROVED",
          resourceId: "{{order_id}}",
        },
      ],
    });
    expect(errorsOf(ok)).toEqual([]);

    const tooEarly = withStep({
      path: "/v2/checkout/orders/{{order_id}}",
      extract: [{ variable: "order_id", from: "json", pointer: "/id" }],
    });
    expect(errorsOf(tooEarly)).toHaveLength(1);
  });

  it("refuses an extraction into PayPal Emulator's own namespaces", () => {
    expect(
      errorsOf(
        withStep({ extract: [{ variable: "run.id", from: "status" }] }),
      ).join(" "),
    ).toMatch(/namespace PayPal Emulator defines/);
  });

  it("accepts the built-in variables anywhere", () => {
    expect(
      errorsOf(
        withStep({
          headers: { "PayPal-Request-Id": "{{run.id}}-create" },
          body: { return_url: "{{paypal-emulator.return_url}}" },
        }),
      ),
    ).toEqual([]);
  });

  it("refuses an unknown key rather than ignoring a misspelt keyword", () => {
    expect(errorsOf(withStep({ asserts: [] })).join(" ")).toMatch(
      /unknown keys: asserts/,
    );
    expect(
      errorsOf(
        withStep({ assert: [{ kind: "status", equals: 200, x: 1 }] }),
      ).join(" "),
    ).toMatch(/unknown keys: x/);
  });

  it("holds the assertion bounds at their edges", () => {
    const status = (equals: unknown) =>
      errorsOf(withStep({ assert: [{ kind: "status", equals }] }));
    expect(status(100)).toEqual([]);
    expect(status(599)).toEqual([]);
    expect(status(99)).toHaveLength(1);
    expect(status(600)).toHaveLength(1);
    expect(status("201")).toHaveLength(1);

    const latency = (maxMs: unknown) =>
      errorsOf(withStep({ assert: [{ kind: "latency", maxMs }] }));
    expect(latency(1)).toEqual([]);
    expect(latency(120_000)).toEqual([]);
    expect(latency(0)).toHaveLength(1);
    expect(latency(120_001)).toHaveLength(1);

    const webhook = (withinMs: unknown) =>
      errorsOf(
        withStep({
          assert: [
            {
              kind: "webhook",
              eventType: "PAYMENT.CAPTURE.COMPLETED",
              resourceId: "{{run.id}}",
              withinMs,
            },
          ],
        }),
      );
    expect(webhook(60_000)).toEqual([]);
    expect(webhook(60_001)).toHaveLength(1);
    expect(webhook(0)).toHaveLength(1);
  });

  it("refuses a webhook type PayPal Emulator does not know, when given the catalogue", () => {
    const step = withStep({
      assert: [
        {
          kind: "webhook",
          eventType: "PAYMENT.CAPTURE.COMPLETE",
          resourceId: "{{run.id}}",
        },
      ],
    });
    expect(errorsOf(step)).toEqual([]);
    expect(errorsOf(step, ["PAYMENT.CAPTURE.COMPLETED"]).join(" ")).toMatch(
      /not an event type PayPal Emulator knows/,
    );
  });

  it("refuses a schema keyword the check does not read", () => {
    const errors = errorsOf(
      withStep({
        assert: [{ kind: "schema", schema: { type: "object", oneOf: [] } }],
      }),
    );
    expect(errors.join(" ")).toMatch(/uses oneOf/);
    expect(
      errorsOf(
        withStep({
          assert: [
            { kind: "schema", schema: { type: "object", pattern: "(" } },
          ],
        }),
      ).join(" "),
    ).toMatch(/not a regular expression/);
  });

  describe("a response pattern that could stall the server (#1486)", () => {
    // Nested inside `properties`, where a real check carries one, so the
    // field the refusal names is the full path to it.
    const patternErrors = (pattern: string) =>
      errorsOf(
        withStep({
          assert: [
            {
              kind: "schema",
              schema: {
                type: "object",
                properties: { id: { type: "string", pattern } },
              },
            },
          ],
        }),
      );
    const field =
      "Step 1 (Create order).assert[0].schema.properties.id.pattern";

    it.each([
      ["(a+)+", "^(a+)+$"],
      ["(a*)*", "(a*)*"],
      ["(\\w+\\s?)*", "^(\\w+\\s?)*$"],
      ["(a?)+", "^(a?)+b$"],
      ["(?:[A-Z]+-)*", "^(?:[A-Z]+-)*$"],
      ["(?<word>\\w+){2,}", "^(?<word>\\w+){2,}$"],
      ["(a+){1,5}", "(a+){1,5}"],
      ["(a+?)+?", "(a+?)+?"],
      // The inner repetition is two groups down: it still nests.
      ["((a+)b)*", "^((a+)b)*$"],
      ["(\\p{L}{1,2})+", "^(\\p{L}{1,2})+$"],
    ])("refuses %s, naming the field and the group", (group, pattern) => {
      const errors = patternErrors(pattern);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(field);
      expect(errors[0]).toContain(
        `repeats a group that itself repeats: ${group}.`,
      );
    });

    it("counts an outer quantifier only when its maximum is above 1: (a+){2} is refused, (a+){1} and (a+){0,1} are not", () => {
      const errors = patternErrors("^(a+){2}$");
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(
        "repeats a group that itself repeats: (a+){2}.",
      );
      expect(patternErrors("^(a+){1}$")).toEqual([]);
      expect(patternErrors("^(a+){0,1}$")).toEqual([]);
    });

    it("refuses a pattern over MAX_PATTERN_CHARS, and holds the cap at its edge", () => {
      const atCap = `^${"a".repeat(MAX_PATTERN_CHARS - 2)}$`;
      expect(atCap).toHaveLength(MAX_PATTERN_CHARS);
      expect(patternErrors(atCap)).toEqual([]);
      const errors = patternErrors(`${atCap}x`);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(field);
      expect(errors[0]).toContain(
        `${MAX_PATTERN_CHARS + 1} characters long, over the ${MAX_PATTERN_CHARS}`,
      );
    });

    it("still refuses a pattern that does not compile", () => {
      expect(patternErrors("(").join(" ")).toMatch(/not a regular expression/);
    });

    it("refuses on import as well as on save, through the same parse", () => {
      const parsed = parseWorkflowText(
        JSON.stringify(
          withStep({
            assert: [{ kind: "schema", schema: { pattern: "^(a+)+$" } }],
          }),
        ),
      );
      expect(parsed.ok).toBe(false);
      expect(parsed.ok ? [] : parsed.errors).toEqual([
        expect.stringContaining(
          "Step 1 (Create order).assert[0].schema.pattern",
        ),
      ]);
    });

    it.each([
      // PayPal resource ids (order, capture, payer, product, plan)
      ["an order id", "^[A-Z0-9]{17}$"],
      ["a payer id", "^[2-9A-HJ-NP-Z]{13}$"],
      ["a product id", "^PROD-[A-Z0-9]{17}$"],
      ["a plan id", "^P-[A-Z0-9]{24}$"],
      ["a webhook event id", "^WH-[0-9A-Z]{17}-[0-9A-Z]{17}$"],
      // Dates, money and codes
      ["an ISO date", "^\\d{4}-\\d{2}-\\d{2}$"],
      [
        "PayPal's RFC 3339 date-time",
        "^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[1-2][0-9]|3[0-1])[T,t]([0-1][0-9]|2[0-3]):[0-5][0-9]:([0-5][0-9]|60)([.][0-9]+)?([Zz]|[+-][0-9]{2}:[0-9]{2})$",
      ],
      ["a currency code", "^[A-Z]{3}$"],
      ["a money value", "^((-?[0-9]+)|(-?([0-9]+)?[.][0-9]+))$"],
      ["an optional fraction", "^\\d+(\\.\\d{1,2})?$"],
      ["a locale", "^[a-z]{2}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|[0-9]{3}))?$"],
      ["a status", "^(CREATED|APPROVED|COMPLETED)$"],
      ["a repeated alternation of atoms", "^(?:[A-Z]|_)+$"],
      ["an exact-count group, repeated", "^(?:[A-F0-9]{2})+$"],
      ["a class holding group syntax", "^[(a+)+]+$"],
      ["escaped parentheses", "^\\(\\d+\\)+$"],
      ["a lookahead", "^(?!\\d+$)\\w+$"],
    ])("accepts %s", (_, pattern) => {
      expect(patternErrors(pattern)).toEqual([]);
    });
  });

  it("caps the steps at MAX_STEPS", () => {
    const step = {
      kind: "request",
      name: "List",
      method: "GET",
      path: "/v1/catalogs/products",
    };
    const raw = (n: number) => ({
      format: "paypal-emulator-workflow",
      version: 1,
      name: "Many",
      steps: Array.from({ length: n }, () => step),
    });
    expect(errorsOf(raw(MAX_STEPS))).toEqual([]);
    expect(errorsOf(raw(MAX_STEPS + 1)).join(" ")).toMatch(/at most 25 steps/);
  });

  it("collects every problem in one pass", () => {
    const errors = errorsOf({
      format: "something-else",
      version: 2,
      name: "",
      steps: [{ kind: "script" }],
    });
    expect(errors).toHaveLength(4);
  });

  it("refuses an approval link that is not PayPal Emulator or the sandbox", () => {
    const raw = {
      format: "paypal-emulator-workflow",
      version: 1,
      name: "Approve",
      steps: [
        { kind: "approval", name: "Approve", url: "https://www.paypal.com/x" },
      ],
    };
    expect(errorsOf(raw).join(" ")).toMatch(/never against live PayPal/);
  });
});

describe("parseWorkflowText", () => {
  it("refuses text that is not JSON, naming the parse error", () => {
    const parsed = parseWorkflowText("{ nope");
    expect(parsed.ok).toBe(false);
    expect(!parsed.ok && parsed.errors[0]).toMatch(/not valid JSON/);
  });

  it("refuses a definition over the character limit before parsing it", () => {
    const parsed = parseWorkflowText(" ".repeat(MAX_DEFINITION_CHARS + 1));
    expect(!parsed.ok && parsed.errors[0]).toMatch(/over the 200,000/);
  });
});

describe("templates", () => {
  it("encodes each value and never the template around it", () => {
    expect(
      renderTemplate(
        "/v2/orders/{{ id }}/capture",
        { id: "A/B C" },
        encodeURIComponent,
      ),
    ).toEqual({ ok: true, value: "/v2/orders/A%2FB%20C/capture" });
  });

  it("names every missing variable once", () => {
    expect(renderTemplate("{{a}}-{{b}}-{{a}}", {})).toEqual({
      ok: false,
      missing: ["a", "b"],
    });
  });

  it("renders the strings of a JSON body and leaves keys and other types alone", () => {
    expect(
      renderJson(
        { "{{k}}": "{{v}}", n: 1, list: ["x-{{v}}", null, true] },
        { k: "key", v: "value" },
      ),
    ).toEqual({
      ok: true,
      value: { "{{k}}": "value", n: 1, list: ["x-value", null, true] },
    });
    expect(renderJson({ a: ["{{nope}}"] }, {})).toEqual({
      ok: false,
      missing: ["nope"],
    });
  });

  it("keeps a value holding quotes valid JSON, because it is substituted before stringify", () => {
    const rendered = renderJson({ note: "{{v}}" }, { v: 'say "hi"' });
    expect(rendered.ok && JSON.stringify(rendered.value)).toBe(
      '{"note":"say \\"hi\\""}',
    );
  });
});

describe("resolvePointer", () => {
  const doc = { a: [{ "b/c": 1, "d~e": 2 }], z: null };

  it("resolves RFC 6901 escapes and array indices", () => {
    expect(resolvePointer(doc, "/a/0/b~1c")).toEqual({ found: true, value: 1 });
    expect(resolvePointer(doc, "/a/0/d~0e")).toEqual({ found: true, value: 2 });
    expect(resolvePointer(doc, "/z")).toEqual({ found: true, value: null });
    expect(resolvePointer(doc, "")).toEqual({ found: true, value: doc });
  });

  it("finds nothing past the end, at a leading zero, or through a scalar", () => {
    expect(resolvePointer(doc, "/a/1")).toEqual({ found: false });
    expect(resolvePointer(doc, "/a/00")).toEqual({ found: false });
    expect(resolvePointer(doc, "/z/q")).toEqual({ found: false });
    expect(resolvePointer(doc, "a")).toEqual({ found: false });
    expect(resolvePointer(doc, "/toString")).toEqual({ found: false });
  });
});

describe("extractValue", () => {
  const body = {
    id: "ORD-1",
    amount: 12.5,
    links: [
      { rel: "self", href: "http://x/self" },
      {
        rel: "approve",
        href: "http://127.0.0.1:2999/api/mock/approve?token=ORD-1",
      },
    ],
    purchase_units: [
      { payments: { captures: [{ links: [{ rel: "refund", href: "r" }] }] } },
    ],
  };
  const response: StepResponse = {
    status: 201,
    headers: { "paypal-debug-id": "dbg" },
    body: JSON.stringify(body),
    durationMs: 5,
  };
  const json = parseResponseJson(response.body);
  const extract = (e: Extraction) => extractValue(e, response, json);

  it("reads the status, a header, a JSON field and a link", () => {
    expect(extract({ variable: "s", from: "status" })).toEqual({
      ok: true,
      value: "201",
    });
    expect(
      extract({ variable: "d", from: "header", name: "PayPal-Debug-Id" }),
    ).toEqual({
      ok: true,
      value: "dbg",
    });
    expect(
      extract({ variable: "a", from: "json", pointer: "/amount" }),
    ).toEqual({
      ok: true,
      value: "12.5",
    });
    expect(extract({ variable: "u", from: "link", rel: "approve" })).toEqual({
      ok: true,
      value: "http://127.0.0.1:2999/api/mock/approve?token=ORD-1",
    });
    expect(
      extract({
        variable: "r",
        from: "link",
        rel: "refund",
        at: "/purchase_units/0/payments/captures/0",
      }),
    ).toEqual({ ok: true, value: "r" });
  });

  it("says why a value is not there", () => {
    expect(
      extract({ variable: "x", from: "header", name: "retry-after" }),
    ).toEqual({
      ok: false,
      reason: "the response carried no retry-after header",
    });
    expect(extract({ variable: "x", from: "json", pointer: "/nope" })).toEqual({
      ok: false,
      reason: "the response body has nothing at /nope",
    });
    expect(extract({ variable: "x", from: "link", rel: "capture" })).toEqual({
      ok: false,
      reason: 'the response has no "capture" link',
    });
    expect(
      extractValue(
        { variable: "x", from: "json", pointer: "/id" },
        response,
        undefined,
      ),
    ).toEqual({ ok: false, reason: "the response body is not JSON" });
  });
});

describe("evaluateSyncAssertion", () => {
  const response: StepResponse = {
    status: 422,
    headers: {},
    body: '{"name":"UNPROCESSABLE_ENTITY","details":[{"issue":"ORDER_NOT_APPROVED"}]}',
    durationMs: 250,
  };
  const json = parseResponseJson(response.body);

  it("states expected and observed for a failed status", () => {
    expect(
      evaluateSyncAssertion(
        { kind: "status", equals: 201 },
        response,
        json,
        {},
      ),
    ).toEqual({
      label: "HTTP status",
      passed: false,
      expected: "201",
      observed: "422",
    });
  });

  it("compares a field as JSON, rendering a templated expectation", () => {
    expect(
      evaluateSyncAssertion(
        { kind: "field", pointer: "/details/0/issue", equals: "{{want}}" },
        response,
        json,
        { want: "ORDER_NOT_APPROVED" },
      ),
    ).toMatchObject({ passed: true, observed: '"ORDER_NOT_APPROVED"' });
    expect(
      evaluateSyncAssertion(
        { kind: "field", pointer: "/missing", equals: 1 },
        response,
        json,
        {},
      ),
    ).toMatchObject({ passed: false, observed: "missing" });
  });

  it("holds the latency ceiling inclusive", () => {
    expect(
      evaluateSyncAssertion({ kind: "latency", maxMs: 250 }, response, json, {})
        ?.passed,
    ).toBe(true);
    expect(
      evaluateSyncAssertion({ kind: "latency", maxMs: 249 }, response, json, {})
        ?.passed,
    ).toBe(false);
  });

  it("checks presence, including a present null", () => {
    expect(
      evaluateSyncAssertion(
        { kind: "present", pointer: "/name" },
        response,
        json,
        {},
      )?.passed,
    ).toBe(true);
    expect(
      evaluateSyncAssertion(
        { kind: "present", pointer: "/id" },
        response,
        undefined,
        {},
      )?.passed,
    ).toBe(false);
  });

  it("leaves the schema and webhook checks to the runner", () => {
    expect(
      evaluateSyncAssertion({ kind: "schema", schema: {} }, response, json, {}),
    ).toBeNull();
  });
});

describe("jsonEqual", () => {
  it("compares structure, not key order or identity", () => {
    expect(jsonEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toBe(true);
    expect(jsonEqual({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true);
    expect(jsonEqual({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(jsonEqual([1], { 0: 1 })).toBe(false);
    expect(jsonEqual("1", 1)).toBe(false);
  });
});

describe("approvalUrlProblem", () => {
  it("allows PayPal Emulator's own loopback pages and PayPal's sandbox checkout", () => {
    for (const url of [
      "http://127.0.0.1:2999/api/mock/approve?token=ORD-1",
      "http://localhost:2999/approve?token=ORD-1",
      "https://www.sandbox.paypal.com/checkoutnow?token=5O1",
    ]) {
      expect(approvalUrlProblem(url), url).toBeNull();
    }
  });

  it("refuses live PayPal, plain-http sandbox, other hosts and non-web schemes", () => {
    for (const url of [
      "https://www.paypal.com/checkoutnow?token=5O1",
      "http://www.sandbox.paypal.com/checkoutnow",
      "https://sandbox.paypal.com.evil.example/x",
      "javascript:alert(1)",
    ]) {
      expect(approvalUrlProblem(url), url).toMatch(/never against live PayPal/);
    }
    expect(approvalUrlProblem("not a url")).toMatch(/not a URL/);
  });
});

describe("stepPathProblem", () => {
  it("accepts a proxy path with a query and placeholders", () => {
    expect(stepPathProblem("/v1/reporting/transactions?fields=all")).toBeNull();
    expect(stepPathProblem("/v2/checkout/orders/{{order_id}}")).toBeNull();
  });

  it("refuses the proxy's own prefix, which the path must not repeat", () => {
    expect(stepPathProblem("/api/paypal/v2/checkout/orders")).toMatch(
      /not a path under PayPal Emulator's proxy/,
    );
  });
});
