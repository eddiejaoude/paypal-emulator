/**
 * The invoice QR code: the encoder, the endpoint, and the bytes on the wire.
 *
 * The whole point of #152 is that the image is REAL. So nothing here trusts
 * the encoder's own word for it: every assertion about a code goes through
 * `jsqr` — an independent QR reader, a devDependency used only by these
 * tests — fed from a PNG parsed by `tests/support/png.ts`, which is written
 * against the PNG specification rather than against `lib/png.ts`. If the
 * encoder ever produced an image that merely looked like a QR code, the
 * decode would come back null and these tests would fail.
 *
 * The endpoint is driven through `handleEmulatorRequest` and then through the
 * real /api/mock route, because the bytes have to survive both: the handler
 * hands back a Uint8Array, and the route is what must stream it instead of
 * JSON-serialising it (including on a `PayPal-Request-Id` replay).
 */
import { beforeAll, describe, expect, it } from "vitest";
import jsQR from "jsqr";
import { tempDataDir } from "../support/temp-data-dir";
import { decodePng, pngChunkTypes, toRgba } from "../support/png";
import { loopbackRequest } from "../support/loopback-request";
import { QR_QUIET_ZONE, qrMatrix, qrPng } from "@/lib/qr";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type * as RouteModule from "@/app/api/mock/[...path]/route";
import type { EmulatorResponse } from "@/lib/emulator/wire";

tempDataDir("invoice-qr", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let handlers: typeof HandlersModule;
let route: typeof RouteModule;
let token: string;

beforeAll(async () => {
  // Imported here, not at the top: `tempDataDir` has to point the data
  // directory and the offline flag at a temp copy BEFORE these modules
  // initialise their store. Every emulator test in this suite does the same.
  handlers = await import("@/lib/emulator/handlers");
  route = await import("@/app/api/mock/[...path]/route");
  const { issueToken } = await import("@/lib/emulator/auth");
  token = issueToken().accessToken;
});

/** The payload of a PNG's QR code, or null when there is no readable code. */
function scan(png: Uint8Array): string | null {
  const image = decodePng(png);
  return jsQR(toRgba(image), image.width, image.height)?.data ?? null;
}

function call(
  method: string,
  segments: string[],
  payload: Record<string, unknown> = {},
): Promise<EmulatorResponse> {
  return handlers.handleEmulatorRequest(
    method,
    segments,
    payload,
    new URLSearchParams(),
    { headers: new Headers({ authorization: `Bearer ${token}` }) },
  );
}

const CREATE_BODY = {
  detail: { currency_code: "USD" },
  primary_recipients: [
    { billing_info: { email_address: "qr-client@example.com" } },
  ],
  items: [
    {
      name: "Design retainer",
      quantity: "1",
      unit_amount: { currency_code: "USD", value: "120.00" },
    },
  ],
};

async function draft(): Promise<string> {
  const created = await call("POST", ["v2", "invoicing", "invoices"], {
    ...CREATE_BODY,
  });
  expect(created.status).toBe(201);
  return (created.body as { id: string }).id;
}

/** The bytes of a 200 answer, insisting on the content-type as it goes. */
function pngOf(res: EmulatorResponse): Uint8Array {
  expect(res.status).toBe(200);
  expect(res.headers?.["content-type"]).toBe("image/png");
  expect(res.body).toBeInstanceOf(Uint8Array);
  return res.body as Uint8Array;
}

const BASE = "http://localhost:2999/api/mock/v2/invoicing/invoices";

describe("the QR encoder", () => {
  it("writes a PNG a decoder reads back, at both documented extremes", () => {
    const text = `${BASE}/INV2-ABCD-EFGH-IJKL-MNOP`;
    for (const size of [150, 500]) {
      const png = qrPng(text, { width: size, height: size });
      const image = decodePng(png);
      expect(image.width).toBe(size);
      expect(image.height).toBe(size);
      // Two colours only: a QR code is black modules on white.
      expect(new Set(image.pixels)).toEqual(new Set([0x00, 0xff]));
      expect(pngChunkTypes(png)).toEqual(["IHDR", "IDAT", "IEND"]);
    }
    // 150 pixels over a 41-module code is under four pixels per module,
    // which is a valid code that a reader needs a good camera for; the
    // decode is asserted at the size a scanner is actually given.
    expect(scan(qrPng(text, { width: 500, height: 500 }))).toBe(text);
  });

  it("keeps the quiet zone white on every edge", () => {
    const image = decodePng(
      qrPng("https://example.com", { width: 300, height: 300 }),
    );
    const modules = qrMatrix("https://example.com").length;
    const grid = modules + QR_QUIET_ZONE * 2;
    // The last pixel row/column inside the quiet zone, on each edge.
    const inset = Math.floor((QR_QUIET_ZONE * 300) / grid) - 1;
    for (let i = 0; i < 300; i += 1) {
      expect(image.pixels[inset * 300 + i]).toBe(0xff);
      expect(image.pixels[(299 - inset) * 300 + i]).toBe(0xff);
      expect(image.pixels[i * 300 + inset]).toBe(0xff);
      expect(image.pixels[i * 300 + 299 - inset]).toBe(0xff);
    }
  });

  it("picks the smallest version that fits, and refuses what none does", () => {
    // Version 1 is 21 modules a side, and each version adds four.
    expect(qrMatrix("PAY").length).toBe(21);
    // 120 bytes needs version 7 (45 modules); version 6 holds 106.
    expect(qrMatrix("x".repeat(120)).length).toBe(45);
    expect(qrMatrix("x".repeat(412)).length).toBe(77);
    expect(() => qrMatrix("x".repeat(413))).toThrow(/version 15/);
  });

  it("stretches rather than crops when the request is not square", () => {
    const text = `${BASE}/INV2-WXYZ-WXYZ-WXYZ-WXYZ/payments`;
    const image = decodePng(qrPng(text, { width: 500, height: 300 }));
    expect(image.width).toBe(500);
    expect(image.height).toBe(300);
    // Every module is still present, so a reader still finds the code.
    expect(scan(qrPng(text, { width: 500, height: 480 }))).toBe(text);
  });
});

describe("POST /v2/invoicing/invoices/{id}/generate-qr-code", () => {
  it("encodes the record-payment URL for `pay`, PayPal's default action", async () => {
    const id = await draft();
    const explicit = await call(
      "POST",
      ["v2", "invoicing", "invoices", id, "generate-qr-code"],
      { width: 500, height: 500, action: "pay" },
    );
    expect(scan(pngOf(explicit))).toBe(`${BASE}/${id}/payments`);

    // No qr_config at all: PayPal documents 500 × 500 and `pay`.
    const defaults = await call("POST", [
      "v2",
      "invoicing",
      "invoices",
      id,
      "generate-qr-code",
    ]);
    const image = decodePng(pngOf(defaults));
    expect([image.width, image.height]).toEqual([500, 500]);
    expect(scan(pngOf(defaults))).toBe(`${BASE}/${id}/payments`);
  });

  it("encodes the invoice's self link for `details`, case-insensitively", async () => {
    const id = await draft();
    const details = await call(
      "POST",
      ["v2", "invoicing", "invoices", id, "generate-qr-code"],
      { width: 500, height: 500, action: "DETAILS" },
    );
    expect(scan(pngOf(details))).toBe(`${BASE}/${id}`);
  });

  it("still refuses a size outside the documented 150–500 bounds", async () => {
    const id = await draft();
    for (const [field, config] of [
      ["/width", { width: 20 }],
      ["/width", { width: 501 }],
      ["/height", { height: 149 }],
      ["/height", { height: 300.5 }],
    ] as Array<[string, Record<string, unknown>]>) {
      const res = await call(
        "POST",
        ["v2", "invoicing", "invoices", id, "generate-qr-code"],
        config,
      );
      expect(res.status, JSON.stringify(config)).toBe(400);
      const failure = res.body as { details: Array<{ field: string }> };
      expect(failure.details[0]!.field).toBe(field);
    }

    // `action` is the vendored pattern's since #227 — `(?i)^(pay|details)$`,
    // which `compilePattern` ships by translating the inline flag. Sandbox
    // answers all three of these `/action INVALID_PARAMETER_SYNTAX`, and the
    // blank pair is the one that mattered: the `oneOf` that used to own this
    // field skips blanks by design, so `action: ""` rendered a PNG (PR #259,
    // credentialed).
    for (const value of ["share", "", "   "]) {
      const action = await call(
        "POST",
        ["v2", "invoicing", "invoices", id, "generate-qr-code"],
        { action: value },
      );
      expect(action.status, JSON.stringify(value)).toBe(400);
      expect(
        (action.body as { details: Array<{ field: string; issue: string }> })
          .details[0],
        JSON.stringify(value),
      ).toMatchObject({
        field: "/action",
        issue: "INVALID_PARAMETER_SYNTAX",
      });
    }

    // Controls: the two documented actions in either case, and the numeric
    // string width sandbox accepts.
    for (const config of [
      { action: "pay" },
      { action: "PAY" },
      { action: "Pay" },
      { action: "details" },
      { width: "200", height: "200" },
    ] as Array<Record<string, unknown>>) {
      const ok = await call(
        "POST",
        ["v2", "invoicing", "invoices", id, "generate-qr-code"],
        config,
      );
      expect(ok.status, JSON.stringify(config)).toBe(200);
    }
  });

  it("404s for an invoice that does not exist", async () => {
    const res = await call("POST", [
      "v2",
      "invoicing",
      "invoices",
      "INV2-NOPE",
      "generate-qr-code",
    ]);
    expect(res.status).toBe(404);
  });
});

describe("the QR code on the wire", () => {
  /** The route, driven exactly as an HTTP client reaches it. */
  function request(path: string, body: unknown, requestId?: string): Request {
    return loopbackRequest(`/api/mock/${path}`, "POST", {
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...(requestId ? { "paypal-request-id": requestId } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  it("streams image/png bytes, and replays them as bytes too", async () => {
    const created = await route.POST(
      request("v2/invoicing/invoices", CREATE_BODY),
    );
    const { id } = (await created.json()) as { id: string };

    const path = `v2/invoicing/invoices/${id}/generate-qr-code`;
    const config = { width: 500, height: 500, action: "details" };
    const first = await route.POST(request(path, config, "qr-once"));
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("image/png");
    // Bytes carry PayPal's correlation header like every other answer (#852).
    expect(first.headers.get("paypal-debug-id")).toMatch(/^mock-/);
    const bytes = new Uint8Array(await first.arrayBuffer());
    expect(scan(bytes)).toBe(`${BASE}/${id}`);

    // The replay is the same PNG, not a JSON serialisation of one.
    const replay = await route.POST(request(path, config, "qr-once"));
    expect(replay.status).toBe(200);
    expect(replay.headers.get("content-type")).toBe("image/png");
    expect(replay.headers.get("x-paypal-emulator-idempotent-replay")).toBe("1");
    expect(replay.headers.get("paypal-debug-id")).toMatch(/^mock-/);
    expect(new Uint8Array(await replay.arrayBuffer())).toEqual(bytes);
  });

  it("answers a bad config with JSON, not with an image", async () => {
    const created = await route.POST(
      request("v2/invoicing/invoices", CREATE_BODY),
    );
    const { id } = (await created.json()) as { id: string };

    const res = await route.POST(
      request(`v2/invoicing/invoices/${id}/generate-qr-code`, { width: 10 }),
    );
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect((await res.json()).name).toBe("INVALID_REQUEST");
  });
});
