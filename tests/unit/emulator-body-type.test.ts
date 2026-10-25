/**
 * A request body that parsed into the wrong JSON TYPE, at the route that
 * reads it (app/api/mock/[...path]/route.ts) and through the gate that
 * answers it (lib/emulator/openapi).
 *
 * Every expectation here is sandbox's answer to the same raw body, measured
 * credentialed for #707 on 2026-10-02:
 *
 *   • a scalar (`"x"`, `1`, `true`) is the deserializer's
 *     `/ MALFORMED_REQUEST_JSON`, in the family's own envelope: the link
 *     kept on Orders v2, `links: []` on a v1 family, and Jackson's own
 *     `VALIDATION_ERROR` on the capture refund;
 *   • `null` is answered exactly as no body at all, on every route probed.
 *
 * Driven through the real route with real Requests, because the bug was in
 * how the route read the body, before any handler or gate saw it.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { loopbackRequest } from "../support/loopback-request";
import type * as RouteModule from "@/app/api/mock/[...path]/route";

tempDataDir("body-type", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let route: typeof RouteModule;
let token: string;

// Imported here, not at the top, so the route arrives after tempDataDir has
// pointed PAYPAL_EMULATOR_DATA_DIR at the throwaway directory.
beforeAll(async () => {
  route = await import("@/app/api/mock/[...path]/route");
  const { issueToken } = await import("@/lib/emulator/auth");
  token = issueToken().accessToken;
});

interface Answer {
  status: number;
  body: {
    name?: string;
    details?: { field?: string; issue: string; location?: string }[];
    links?: Record<string, string>[];
    information_link?: string;
  };
}

/** POST or PATCH a raw body, declared JSON, exactly as a client wrote it. */
async function send(
  path: string,
  raw: string | undefined,
  method: "POST" | "PATCH" = "POST",
): Promise<Answer> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
  };
  if (raw !== undefined) headers["content-type"] = "application/json";
  const res = await route[method](
    loopbackRequest(`/api/mock/${path}`, method, {
      headers,
      ...(raw === undefined ? {} : { body: raw }),
    }),
  );
  return { status: res.status, body: (await res.json()) as Answer["body"] };
}

/** The answer with its per-request debug_id removed, for comparing two. */
function comparable({ status, body }: Answer): unknown {
  const { debug_id: _debugId, ...rest } = body as Record<string, unknown>;
  return { status, body: rest };
}

const MALFORMED = {
  field: "/",
  location: "body",
  issue: "MALFORMED_REQUEST_JSON",
  description: "The request JSON is not well formed.",
};

describe("a scalar body", () => {
  it.each(['"x"', "1", "true"])(
    "Orders v2 answers %s at / and keeps its link",
    async (raw) => {
      const answer = await send("v2/checkout/orders", raw);
      expect(answer.status).toBe(400);
      expect(answer.body.name).toBe("INVALID_REQUEST");
      expect(answer.body.details).toEqual([MALFORMED]);
      expect(answer.body.links).toEqual([
        expect.objectContaining({
          rel: "information_link",
          encType: "application/json",
        }),
      ]);
    },
  );

  it.each([
    ["v1/catalogs/products", '"x"', "POST"],
    ["v1/billing/plans", "false", "POST"],
    ["v1/billing/plans", "[]", "POST"],
    ["v1/billing/plans/P-NOPE", "{}", "PATCH"],
    ["v1/billing/plans/P-NOPE", "1", "PATCH"],
  ] as const)(
    "a v1 family answers %s with %s at / and no link",
    async (path, raw, method) => {
      const answer = await send(path, raw, method);
      expect(answer.status).toBe(400);
      expect(answer.body.name).toBe("INVALID_REQUEST");
      expect(answer.body.details).toEqual([MALFORMED]);
      expect(answer.body.links).toEqual([]);
    },
  );

  it.each([
    [
      '"x"',
      "Cannot construct instance of `com.paypal.merchant.payment.model.v2.RefundRequest` (although at least one Creator exists): no String-argument constructor/factory method to deserialize from String value ('x')",
    ],
    [
      '"  "',
      'Cannot coerce empty String ("") to `com.paypal.merchant.payment.model.v2.RefundRequest` value (but could if coercion was enabled using `CoercionConfig`)',
    ],
    [
      "-3",
      "Cannot construct instance of `com.paypal.merchant.payment.model.v2.RefundRequest` (although at least one Creator exists): no int/Int-argument constructor/factory method to deserialize from Number value (-3)",
    ],
    [
      "9999999999",
      "Cannot construct instance of `com.paypal.merchant.payment.model.v2.RefundRequest` (although at least one Creator exists): no long/Long-argument constructor/factory method to deserialize from Number value (9999999999)",
    ],
    [
      "100000000000000000000",
      "Cannot construct instance of `com.paypal.merchant.payment.model.v2.RefundRequest` (although at least one Creator exists): no BigInteger-argument constructor/factory method to deserialize from Number value (100000000000000000000)",
    ],
    [
      "1.5",
      "Cannot construct instance of `com.paypal.merchant.payment.model.v2.RefundRequest` (although at least one Creator exists): no double/Double-argument constructor/factory method to deserialize from Number value (1.5)",
    ],
    [
      "-0.0001",
      "Cannot construct instance of `com.paypal.merchant.payment.model.v2.RefundRequest` (although at least one Creator exists): no double/Double-argument constructor/factory method to deserialize from Number value (-1.0E-4)",
    ],
    [
      "12345678.5",
      "Cannot construct instance of `com.paypal.merchant.payment.model.v2.RefundRequest` (although at least one Creator exists): no double/Double-argument constructor/factory method to deserialize from Number value (1.23456785E7)",
    ],
    [
      "false",
      "Cannot construct instance of `com.paypal.merchant.payment.model.v2.RefundRequest` (although at least one Creator exists): no boolean/Boolean-argument constructor/factory method to deserialize from boolean value (false)",
    ],
    [
      "[1]",
      "Cannot deserialize value of type `com.paypal.merchant.payment.model.v2.RefundRequest` from Array value (token `JsonToken.START_ARRAY`)",
    ],
  ])(
    "the capture refund answers %s in its own VALIDATION_ERROR",
    async (raw, issue) => {
      // Ahead of the capture lookup, as at sandbox: the id names nothing.
      const answer = await send("v2/payments/captures/CAP-NOPE/refund", raw);
      expect(answer.status).toBe(400);
      expect(answer.body.name).toBe("VALIDATION_ERROR");
      expect(answer.body.details).toEqual([{ field: "", issue }]);
      expect(answer.body.information_link).toBe(
        "https://developer.paypal.com/docs/api/payments/#errors",
      );
    },
  );

  it("decorates an authorization void scalar refusal like the route", async () => {
    // #707 did not probe this bodiless operation with a body, so the 400 is
    // inferred from the route's measured 404 and 422 decoration (#732).
    const answer = await send(
      "v2/payments/authorizations/AUTH-NOPE/void",
      '"x"',
    );
    expect(answer.status).toBe(400);
    expect(answer.body.name).toBe("INVALID_REQUEST");
    expect(answer.body.details).toEqual([MALFORMED]);
    expect(answer.body.links).toEqual([
      {
        href: "https://developer.paypal.com/api/rest/responses/#error-INVALID_REQUEST",
        rel: "information_link",
      },
    ]);
  });

  it("is refused at / on a route the gate does not hold, not read as {}", async () => {
    // Payouts v1 is vendored with its gate off, so the router answers it.
    // An empty object here is refused field by field instead.
    const answer = await send("v1/payments/payouts", '"x"');
    expect(answer.status).toBe(400);
    expect(answer.body.name).toBe("INVALID_REQUEST");
    expect(answer.body.details).toEqual([MALFORMED]);
  });

  it.each(['"x"', "1", "true"])(
    "find-eligible-methods answers %s at its measured empty field",
    async (raw) => {
      const answer = await send("v2/payments/find-eligible-methods", raw);
      expect(answer.status).toBe(400);
      expect(answer.body.name).toBe("INVALID_REQUEST");
      expect(answer.body.details).toEqual([{ ...MALFORMED, field: "" }]);
    },
  );
});

describe("a null body", () => {
  it("is answered exactly as no body at all", async () => {
    for (const path of ["v2/checkout/orders", "v1/catalogs/products"]) {
      expect(comparable(await send(path, "null"))).toEqual(
        comparable(await send(path, "")),
      );
    }
  });

  it.each(["null", "", "   ", undefined])(
    "find-eligible-methods distinguishes absent-like %s from an object",
    async (raw) => {
      const answer = await send("v2/payments/find-eligible-methods", raw);
      expect(answer.status).toBe(400);
      expect(answer.body.name).toBe("INVALID_REQUEST");
      expect(answer.body.details).toEqual([
        {
          field: "/",
          location: "body",
          issue: "INVALID_PARAMETER_VALUE",
          description: "The value of a field is invalid.",
        },
      ]);
    },
  );

  it("find-eligible-methods still accepts an explicit empty object", async () => {
    const answer = await send("v2/payments/find-eligible-methods", "{}");
    expect(answer.status).toBe(200);
  });

  it("reaches the handler as {}, as a bodiless POST does", async () => {
    // A capture takes an optional body, so `{}` passes the gate and the
    // handler answers the id that names nothing: sandbox's 404 to both.
    for (const raw of ["null", "", "   ", undefined]) {
      const answer = await send("v2/checkout/orders/ORDER-NOPE/capture", raw);
      expect(answer.status).toBe(404);
      expect(answer.body.name).toBe("RESOURCE_NOT_FOUND");
    }
  });
});
