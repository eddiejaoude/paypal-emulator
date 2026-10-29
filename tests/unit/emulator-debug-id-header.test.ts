/**
 * The `Paypal-Debug-Id` header on every emulator answer (#852).
 *
 * PayPal returns its correlation id as a response header on API answers,
 * successes included: its integration checklist asks for the debug ids of
 * completed sales and whether "the Paypal-Debug-Id header returned in the
 * API Response" is stored
 * (https://developer.paypal.com/platforms/integration-checklist). The
 * emulator stamps it in one place, respond() in
 * app/api/mock/[...path]/route.ts: the body's `debug_id` where the body has
 * one, so the header, the body and the server log quote one id, and a minted
 * one otherwise.
 *
 * Driven through the real route with real Requests, because what is under
 * test is which exits pass through respond(), and a handler-level test
 * cannot see an exit that bypasses it. The invoice QR code's PNG is pinned
 * beside its other wire assertions in tests/unit/invoice-qr.test.ts, and the
 * offline gate's 409 in tests/unit/sandbox-snapshot.test.ts.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { loopbackRequest } from "../support/loopback-request";
import type * as RouteModule from "@/app/api/mock/[...path]/route";

tempDataDir("debug-id-header", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let route: typeof RouteModule;
let token: string;
let certId: string;

// Imported here, not at the top, so the route arrives after tempDataDir has
// pointed PAYPAL_EMULATOR_DATA_DIR at the throwaway directory.
beforeAll(async () => {
  route = await import("@/app/api/mock/[...path]/route");
  const { issueToken } = await import("@/lib/emulator/auth");
  token = issueToken().accessToken;
  const { signingMaterial } = await import("@/lib/emulator/cert");
  certId = signingMaterial().certId;
});

const ORDER_BODY = {
  intent: "CAPTURE",
  purchase_units: [{ amount: { currency_code: "USD", value: "10.00" } }],
};

/** The emulator's minted id: `mock-` and twelve characters. */
const MINTED = /^mock-\S{12}$/;

function authed(extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${token}`, ...extra };
}

async function createOrder(): Promise<Response> {
  return route.POST(
    loopbackRequest("/api/mock/v2/checkout/orders", "POST", {
      headers: authed({ "content-type": "application/json" }),
      body: JSON.stringify(ORDER_BODY),
    }),
  );
}

async function orderId(): Promise<string> {
  const created = await createOrder();
  expect(created.status).toBe(201);
  return ((await created.json()) as { id: string }).id;
}

/** The header, asserted present, and the body's debug_id. */
async function ids(
  res: Response,
): Promise<{ header: string; body: string | undefined }> {
  const header = res.headers.get("paypal-debug-id");
  expect(header, `no Paypal-Debug-Id on a ${res.status}`).toBeTruthy();
  const text = await res.text();
  const parsed: unknown = text ? JSON.parse(text) : null;
  const body =
    typeof parsed === "object" && parsed !== null && "debug_id" in parsed
      ? String(parsed.debug_id)
      : undefined;
  return { header: header ?? "", body };
}

describe("the Paypal-Debug-Id header", () => {
  it("equals the body's debug_id on an error", async () => {
    const res = await route.GET(
      loopbackRequest("/api/mock/v2/checkout/orders/ORDER-NOPE", "GET", {
        headers: authed(),
      }),
    );

    expect(res.status).toBe(404);
    const { header, body } = await ids(res);
    expect(body).toMatch(MINTED);
    expect(header).toBe(body);
  });

  it("is minted on a 2xx, whose body has no debug_id", async () => {
    const res = await createOrder();

    expect(res.status).toBe(201);
    const { header, body } = await ids(res);
    expect(body).toBeUndefined();
    expect(header).toMatch(MINTED);
  });

  it("is a fresh id on every answer, not one per process", async () => {
    const first = (await createOrder()).headers.get("paypal-debug-id");
    const second = (await createOrder()).headers.get("paypal-debug-id");

    expect(first).not.toBe(second);
  });
});

describe("boundary: answers with no JSON body still carry it", () => {
  it("a 204", async () => {
    const id = await orderId();
    const res = await route.PATCH(
      loopbackRequest(`/api/mock/v2/checkout/orders/${id}`, "PATCH", {
        headers: authed({ "content-type": "application/json" }),
        body: "[]",
      }),
    );

    expect(res.status).toBe(204);
    expect(res.headers.get("paypal-debug-id")).toMatch(MINTED);
  });

  it("the approve leg's redirect", async () => {
    const id = await orderId();
    const res = await route.GET(
      loopbackRequest(`/api/mock/approve?token=${id}`, "GET", {
        headers: { accept: "text/html" },
      }),
    );

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/approve?token=${id}`);
    expect(res.headers.get("paypal-debug-id")).toMatch(MINTED);
  });

  it("the PEM signing certificate", async () => {
    const res = await route.GET(
      loopbackRequest(`/api/mock/v1/notifications/certs/${certId}`),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/x-pem-file");
    expect(await res.text()).toContain("BEGIN CERTIFICATE");
    expect(res.headers.get("paypal-debug-id")).toMatch(MINTED);
  });
});

describe("boundary: an idempotent replay", () => {
  it("carries the stored error body's id, the one the first answer gave", async () => {
    const id = await orderId();
    const capture = () =>
      route.POST(
        loopbackRequest(`/api/mock/v2/checkout/orders/${id}/capture`, "POST", {
          headers: authed({ "paypal-request-id": `debug-id-${id}` }),
        }),
      );

    const first = await ids(await capture());
    const replayed = await capture();

    expect(replayed.status).toBe(422);
    expect(replayed.headers.get("x-paypal-emulator-idempotent-replay")).toBe(
      "1",
    );
    const replay = await ids(replayed);
    expect(first.header).toBe(first.body);
    expect(replay.body).toBe(first.body);
    expect(replay.header).toBe(first.body);
  });

  it("carries a header on a replayed 2xx too", async () => {
    const create = () =>
      route.POST(
        loopbackRequest("/api/mock/v2/checkout/orders", "POST", {
          headers: authed({
            "content-type": "application/json",
            "paypal-request-id": "debug-id-replayed-create",
          }),
          body: JSON.stringify(ORDER_BODY),
        }),
      );

    await create();
    const replayed = await create();

    expect(replayed.headers.get("x-paypal-emulator-idempotent-replay")).toBe(
      "1",
    );
    expect(replayed.headers.get("paypal-debug-id")).toMatch(MINTED);
  });
});

describe("boundary: the exits that answer before the router", () => {
  it("the 415 for a body that is not JSON", async () => {
    const res = await route.POST(
      loopbackRequest("/api/mock/v2/checkout/orders", "POST", {
        headers: authed({ "content-type": "text/plain" }),
        body: JSON.stringify(ORDER_BODY),
      }),
    );

    expect(res.status).toBe(415);
    expect(res.headers.get("paypal-debug-id")).toMatch(MINTED);
  });

  it("the 413 for a multipart body over the cap", async () => {
    const res = await route.POST(
      loopbackRequest(
        "/api/mock/v1/customer/disputes/PP-D-NOPE/provide-evidence",
        "POST",
        {
          headers: authed({
            "content-type": "multipart/form-data; boundary=x",
            "content-length": String(11 * 1024 * 1024),
          }),
        },
      ),
    );

    expect(res.status).toBe(413);
    expect(res.headers.get("paypal-debug-id")).toMatch(MINTED);
  });

  it("the 400 for a body that is not well-formed JSON, matching its body", async () => {
    const res = await route.POST(
      loopbackRequest("/api/mock/v2/checkout/orders", "POST", {
        headers: authed({ "content-type": "application/json" }),
        body: "{not json",
      }),
    );

    expect(res.status).toBe(400);
    const { header, body } = await ids(res);
    expect(body).toMatch(MINTED);
    expect(header).toBe(body);
  });
});
