/**
 * Turning an API Explorer draft into a request.
 *
 * `buildExplorerRequest` runs twice per send: once in the browser to draw the
 * preview pane, and once on the server inside `sendExplorerRequest` to decide
 * what actually goes on the wire. That is the point of the module being pure,
 * and it is what these cases defend: the preview cannot promise one request
 * while the Server Action sends another, and nothing a browser puts in a draft
 * can change which endpoint is addressed.
 *
 * The boundaries that matter are all about the path. A path parameter is
 * interpolated into a URL, so an empty one collapses the template, a slash
 * addresses a different endpoint, a segment of nothing but dots is resolved
 * away by the URL parser, and a control character is never an id.
 *
 * The last block is about the other pair of lists that has to agree: the
 * headers the proxy forwards and the headers the Explorer offers a control
 * for.
 */
import { describe, expect, it } from "vitest";
import {
  EXPLORER_HEADERS,
  buildExplorerRequest,
  headerProblem,
  isMutating,
  newRequestId,
  pathParameterNames,
  pathParameterProblem,
  type ExplorerDraft,
} from "@/lib/explorer/request";
import { FORWARD_REQUEST_HEADERS } from "@/lib/proxy-headers";
import type { CatalogOperation, CatalogParameter } from "@/lib/explorer/types";
import { SAMPLE_TRANSACTIONS } from "@/lib/sample-ids";

function operation(
  overrides: Partial<CatalogOperation> = {},
): CatalogOperation {
  return {
    id: "POST /v2/checkout/orders",
    family: "checkout_orders_v2",
    method: "POST",
    path: "/v2/checkout/orders",
    operationId: "orders.create",
    summary: "Create order",
    tags: ["orders"],
    emulated: true,
    docs: "https://developer.paypal.com/api/orders/v2/orders-create",
    parameters: [],
    requestBody: {
      kind: "json",
      required: true,
      schema: { type: "object" },
      examples: [],
    },
    responses: [],
    ...overrides,
  };
}

function parameter(
  name: string,
  location: CatalogParameter["in"],
  required = false,
): CatalogParameter {
  return { name, in: location, required, schema: { type: "string" } };
}

function draft(overrides: Partial<ExplorerDraft> = {}): ExplorerDraft {
  return {
    operationId: "POST /v2/checkout/orders",
    pathParams: {},
    queryParams: {},
    headers: {},
    ...overrides,
  };
}

describe("pathParameterNames", () => {
  it("reads the braces in order, and finds none in a literal template", () => {
    expect(pathParameterNames("/v2/checkout/orders/{id}/capture")).toEqual([
      "id",
    ]);
    expect(
      pathParameterNames("/v1/payments/payouts-item/{payout_item_id}/cancel"),
    ).toEqual(["payout_item_id"]);
    expect(pathParameterNames("/v2/checkout/orders")).toEqual([]);
  });
});

describe("pathParameterProblem", () => {
  it("accepts an id the emulator or PayPal would mint", () => {
    expect(pathParameterProblem("id", "ORD-4KJ2M9")).toBeNull();
    expect(
      pathParameterProblem("id", SAMPLE_TRANSACTIONS.referencedOrder),
    ).toBeNull();
    // Trimmed, because a pasted id brings whitespace with it.
    expect(pathParameterProblem("id", "  ORD-1  ")).toBeNull();
    // A dot INSIDE an id is a real id. Invoicing publishes invoice numbers
    // with one, and the URL parser resolves nothing here, so refusing it
    // would cost a whole family of ids to catch a mistake nobody made.
    expect(pathParameterProblem("invoice_id", "INV2-XXXX.1")).toBeNull();
    expect(pathParameterProblem("invoice_id", "7.0")).toBeNull();
  });

  it("refuses a value that would collapse or redirect the path", () => {
    expect(pathParameterProblem("id", undefined)).toMatch(/required/);
    expect(pathParameterProblem("id", "")).toMatch(/required/);
    expect(pathParameterProblem("id", "   ")).toMatch(/required/);
    expect(pathParameterProblem("id", "a/b")).toMatch(/slash/);
    expect(pathParameterProblem("id", "ORD\u00001")).toMatch(
      /control character/,
    );
    expect(pathParameterProblem("id", "ORD\t1")).toMatch(/control character/);
    // Trailing whitespace from a paste is noise and is trimmed; a control
    // character INSIDE the id is a mistake and is refused.
    expect(pathParameterProblem("id", "ORD-1\n")).toBeNull();
  });

  // `encodeURIComponent` leaves a dot alone, and the WHATWG parser resolves
  // the segment inside the Server Action's own fetch: the request would be
  // sent, and recorded, under a path the preview never showed.
  it("refuses a value that is only dots, which the URL parser resolves away", () => {
    expect(pathParameterProblem("id", ".")).toMatch(/only dots/);
    expect(pathParameterProblem("id", "..")).toMatch(/only dots/);
    expect(pathParameterProblem("id", "  ..  ")).toMatch(/only dots/);

    // The refusal is what stands between the draft and this: one dot segment
    // moves the call to a different published endpoint.
    expect(
      new URL("http://localhost:2999/api/paypal/v2/checkout/orders/../capture")
        .pathname,
    ).toBe("/api/paypal/v2/checkout/capture");

    const built = buildExplorerRequest(
      operation({ method: "POST", path: "/v2/checkout/orders/{id}/capture" }),
      draft({ pathParams: { id: ".." }, body: "{}" }),
    );
    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.error).toMatch(/only dots/);
  });
});

// Both halves of a header are rejectable by undici, and the developer must
// read which field is wrong rather than `Headers.append: "..." is an invalid
// header value`. Measured against Node's own fetch (v26.8.2): a value
// carrying NUL, CR or LF fails `Headers.append`, a value carrying any other
// C0 character or DEL reaches dispatch and fails there with
// `invalid <name> header`, a value carrying an interior tab is SENT, and a
// name outside RFC 9110's token set fails `Headers.append` as an invalid
// header name. The guard follows those measurements, so the tab is allowed
// and everything else in the class is refused.
describe("headerProblem", () => {
  it("accepts a header PayPal publishes and a draft can send", () => {
    expect(headerProblem("PayPal-Request-Id", "paypal-emulator-1")).toBeNull();
    expect(headerProblem("prefer", "return=representation")).toBeNull();
    // A URL value keeps its colons and slashes: only the name is a token.
    expect(
      headerProblem("PayPal-Mock-Response", '{"mock_application_codes":"x"}'),
    ).toBeNull();
    // Whitespace around a pasted value is noise and is trimmed, exactly as
    // `pathParameterProblem` treats a pasted id.
    expect(headerProblem("prefer", " return=minimal\n")).toBeNull();
    // An interior tab is the one member of the control class undici really
    // sends, and RFC 9110 allows it in a field value, so a recorded value
    // carrying one replays unedited instead of being refused.
    expect(headerProblem("prefer", "return=minimal\tx")).toBeNull();
  });

  it("refuses a value carrying a control character, and names the header", () => {
    expect(
      headerProblem(
        "PayPal-Request-Id",
        "paypal-emulator-1\r\nPrefer: return=minimal",
      ),
    ).toMatch(/PayPal-Request-Id contains a control character/);
    expect(headerProblem("prefer", "a\u0000b")).toMatch(/control character/);
    expect(headerProblem("prefer", "a\u0001b")).toMatch(/control character/);
    expect(headerProblem("prefer", "a\u007fb")).toMatch(/control character/);
  });

  it("refuses a name outside HTTP's token set, and names it", () => {
    expect(headerProblem("x test", "v")).toMatch(/x test is not a header name/);
    expect(headerProblem("x:test", "v")).toMatch(/is not a header name/);
  });

  // A bad name is echoed back so the field can be found, which says nothing
  // when the offending character is one the developer cannot see: they read
  // "xtest is not a header name" and see letters only. The code point is what
  // makes it findable, and it is true of a visible non-ASCII character too.
  it("names the code point when a bad name holds a character outside ASCII", () => {
    expect(headerProblem("x\u200btest", "v")).toMatch(
      /cannot have \(U\+200B\)/,
    );
    expect(headerProblem("x\u00a0test", "v")).toMatch(
      /cannot have \(U\+00A0\)/,
    );
    expect(headerProblem("x\u0001test", "v")).toMatch(
      /cannot have \(U\+0001\)/,
    );
    // A character above U+FFFF is two UTF-16 code units, so a class without
    // the `u` flag names the surrogate half `U+D83D` here, for a character
    // the developer can plainly see.
    expect(headerProblem("x\u{1f600}test", "v")).toMatch(
      /cannot have \(U\+1F600\)/,
    );
  });

  it("says what is missing when a header has no name at all", () => {
    expect(headerProblem("", "v")).toBe(
      "A header needs a name before its value.",
    );
  });
});

describe("buildExplorerRequest", () => {
  it("takes the method and template from the catalog, never from the draft", () => {
    const built = buildExplorerRequest(
      operation({ method: "PATCH", path: "/v2/checkout/orders/{id}" }),
      draft({ pathParams: { id: "ORD-1" } }),
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.request.method).toBe("PATCH");
    expect(built.request.path).toBe("/v2/checkout/orders/ORD-1");
  });

  it("percent-encodes a path parameter rather than trusting it", () => {
    const built = buildExplorerRequest(
      operation({ method: "GET", path: "/v2/checkout/orders/{id}" }),
      draft({ pathParams: { id: "ORD 1?x=2#y" } }),
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.request.path).toBe("/v2/checkout/orders/ORD%201%3Fx%3D2%23y");
  });

  it("refuses a missing path parameter instead of sending a collapsed URL", () => {
    const built = buildExplorerRequest(
      operation({ method: "GET", path: "/v2/checkout/orders/{id}" }),
      draft(),
    );
    expect(built).toEqual({ ok: false, error: expect.any(String) });
  });

  it("sends only the query parameters the document declares", () => {
    const built = buildExplorerRequest(
      operation({
        method: "GET",
        path: "/v1/catalogs/products",
        requestBody: null,
        parameters: [
          parameter("page_size", "query"),
          parameter("page", "query"),
        ],
      }),
      draft({
        queryParams: {
          page_size: "20",
          page: "  2  ",
          total_required: "true",
        },
      }),
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    // `total_required` is undeclared, so it is dropped: the catalog is the
    // contract, and a parameter PayPal does not publish has nothing to mean.
    expect(built.request.path).toBe(
      "/v1/catalogs/products?page_size=20&page=2",
    );
  });

  it("treats a blank query value as a filter that was not applied", () => {
    const built = buildExplorerRequest(
      operation({
        method: "GET",
        path: "/v1/customer/disputes",
        requestBody: null,
        parameters: [parameter("dispute_state", "query")],
      }),
      draft({ queryParams: { dispute_state: "   " } }),
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.request.path).toBe("/v1/customer/disputes");
  });

  it("refuses when a required query or header parameter is missing", () => {
    const missingQuery = buildExplorerRequest(
      operation({
        method: "GET",
        path: "/v3/vault/payment-tokens",
        requestBody: null,
        parameters: [parameter("customer_id", "query", true)],
      }),
      draft(),
    );
    expect(missingQuery.ok).toBe(false);
    if (missingQuery.ok) return;
    expect(missingQuery.error).toContain("customer_id");

    const missingHeader = buildExplorerRequest(
      operation({ parameters: [parameter("Prefer", "header", true)] }),
      draft({ body: "{}" }),
    );
    expect(missingHeader.ok).toBe(false);
    if (missingHeader.ok) return;
    expect(missingHeader.error).toContain("Prefer");
  });

  it("forwards only the headers the proxy's allow-list carries", () => {
    const built = buildExplorerRequest(
      operation(),
      draft({
        body: "{}",
        headers: {
          "PayPal-Request-Id": "paypal-emulator-1",
          Prefer: "return=representation",
          // PayPal Emulator mints this one. A draft that set it would either leak a
          // token or overwrite the real credential.
          Authorization: "Bearer attacker",
          "PayPal-Auth-Assertion": "nope",
          "X-Forwarded-For": "10.0.0.1",
          // Left blank in the form: a header nobody filled in is a header
          // nobody sent, not an empty one PayPal has to interpret.
          "PayPal-Partner-Attribution-Id": "   ",
        },
      }),
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.request.headers).toEqual({
      "PayPal-Request-Id": "paypal-emulator-1",
      Prefer: "return=representation",
      "Content-Type": "application/json",
    });
  });

  // Without this the value reaches undici, which answers `Headers.append:
  // "..." is an invalid header value` — an internal, in place of the name of
  // the field that is wrong.
  it("refuses a header value carrying a control character", () => {
    const built = buildExplorerRequest(
      operation(),
      draft({
        body: "{}",
        headers: {
          "PayPal-Request-Id": "paypal-emulator-1\r\nPrefer: return=minimal",
        },
      }),
    );
    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.error).toContain("PayPal-Request-Id");
    expect(built.error).toMatch(/control character/);
  });

  it("declares a JSON content type only when a body is actually sent", () => {
    const withBody = buildExplorerRequest(operation(), draft({ body: "{}" }));
    expect(withBody.ok && withBody.request.headers["Content-Type"]).toBe(
      "application/json",
    );

    const blankBody = buildExplorerRequest(operation(), draft({ body: "   " }));
    expect(blankBody.ok).toBe(true);
    if (!blankBody.ok) return;
    expect(blankBody.request.body).toBeUndefined();
    expect(blankBody.request.headers["Content-Type"]).toBeUndefined();

    const noBodyOperation = buildExplorerRequest(
      operation({ method: "GET", requestBody: null }),
      draft({ body: '{"ignored":true}' }),
    );
    expect(noBodyOperation.ok).toBe(true);
    if (!noBodyOperation.ok) return;
    expect(noBodyOperation.request.body).toBeUndefined();
  });

  it("never sends a body on GET, whatever the draft holds", () => {
    const built = buildExplorerRequest(
      operation({ method: "GET" }),
      draft({ body: '{"intent":"CAPTURE"}' }),
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.request.body).toBeUndefined();
  });

  it("refuses to author a body PayPal publishes only as multipart", () => {
    // The operation stays in the catalog so it is discoverable; the builder is
    // where it stops, rather than the browser quietly posting JSON at it.
    const built = buildExplorerRequest(
      operation({
        method: "POST",
        path: "/v1/customer/disputes/{id}/accept-claim",
        requestBody: {
          kind: "unsupported",
          required: true,
          mediaTypes: ["multipart/form-data"],
        },
      }),
      draft({ pathParams: { id: "PP-D-1" }, body: "{}" }),
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.request.body).toBeUndefined();
  });
});

describe("idempotency", () => {
  it("names the methods that earn a PayPal-Request-Id", () => {
    expect(isMutating("POST")).toBe(true);
    expect(isMutating("PUT")).toBe(true);
    expect(isMutating("PATCH")).toBe(true);
    expect(isMutating("GET")).toBe(false);
    expect(isMutating("DELETE")).toBe(false);
    expect(isMutating("post")).toBe(false);
  });

  it("mints a distinct, prefixed key each time it is asked", () => {
    const first = newRequestId();
    const second = newRequestId();
    expect(first).toMatch(/^paypal-emulator-[0-9a-f-]{36}$/);
    expect(second).not.toBe(first);
  });
});

/**
 * The two lists are one decision: what the proxy forwards
 * (`FORWARD_REQUEST_HEADERS`, lib/proxy-headers.ts) and what the Explorer
 * offers a control for (`EXPLORER_HEADERS`). They used to be two copies, and
 * the test here compared one of them with a hand-typed copy of itself, which
 * only editing that constant could fail.
 */
describe("the Explorer's header controls against the proxy's allow-list", () => {
  const forwarded = FORWARD_REQUEST_HEADERS.map((name) => name.toLowerCase());
  const offered = EXPLORER_HEADERS.map((name) => name.toLowerCase());

  // A control for a header the proxy drops does nothing and says nothing:
  // the developer types a value, the preview shows it, and the target never
  // sees it.
  it("offers nothing the proxy would drop", () => {
    for (const name of offered) expect(forwarded).toContain(name);
  });

  // The other direction, spelled out rather than left implicit: these three
  // are forwarded and deliberately not offered, and a fourth appearing here
  // is the proxy having learned a header the form should now be deciding
  // about. `headerRefusal` in components/dashboard/explorer/index.tsx is what
  // tells the developer where each one went.
  it("hides only the three the developer does not own", () => {
    expect(forwarded.filter((name) => !offered.includes(name))).toEqual([
      // PayPal Emulator mints the token.
      "authorization",
      // Follows from the body.
      "content-type",
      // Every operation the Explorer can author answers JSON.
      "accept",
    ]);
  });
});
