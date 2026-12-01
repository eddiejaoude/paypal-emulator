/**
 * The webhook signing control route (#1201), offline, against a real
 * temporary data directory and so a real signing key.
 *
 * @route /api/paypal-emulator/webhooks/sign
 *
 * What a test harness observes: the headers it answers are the ones an
 * emulator delivery carries, and the emulator's own verify-webhook-signature
 * (what a handler calls) answers SUCCESS for the body they were made for and
 * FAILURE for any other; each malformed request is a 400 naming what was
 * wrong; and a page on another origin is refused. The tunnel and
 * Cloudflare-edge refusals are route-handler-local-gate.test.ts's, which
 * discovers every route.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type * as SignRoute from "@/app/api/paypal-emulator/webhooks/sign/route";
import type * as WebhookHandlers from "@/lib/emulator/handlers/webhooks";
import { loopbackRequest } from "../support/loopback-request";
import { tempDataDir } from "../support/temp-data-dir";

const dir = tempDataDir("webhook-sign-route", {
  environment: "offline",
  noForwardUrl: true,
});

let route: typeof SignRoute;
let handlers: typeof WebhookHandlers;

beforeAll(async () => {
  // Deferred: the data dir, where the signing key is made, has to be in
  // place first (tempDataDir).
  route = await import("@/app/api/paypal-emulator/webhooks/sign/route");
  handlers = await import("@/lib/emulator/handlers/webhooks");
});

function post(body: unknown, headers: Record<string, string> = {}) {
  return route.POST(
    loopbackRequest("/api/paypal-emulator/webhooks/sign", "POST", {
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

async function signed(request: unknown): Promise<Record<string, string>> {
  const res = await post(request);
  expect(res.status).toBe(200);
  const answer = (await res.json()) as { headers: Record<string, string> };
  return answer.headers;
}

/**
 * The emulator's verify-webhook-signature verdict for a delivery: the
 * postback a handler sends, built from the headers and the body it received.
 */
async function verdict(
  headers: Record<string, string>,
  body: string,
  webhookId = headers["x-paypal-emulator-webhook-id"] ?? "",
): Promise<unknown> {
  const answer = await handlers.handleVerifyWebhookSignature({
    auth_algo: headers["paypal-auth-algo"] ?? "",
    cert_url: headers["paypal-cert-url"] ?? "",
    transmission_id: headers["paypal-transmission-id"] ?? "",
    transmission_sig: headers["paypal-transmission-sig"] ?? "",
    transmission_time: headers["paypal-transmission-time"] ?? "",
    webhook_id: webhookId,
    webhook_event: JSON.parse(body) as Record<string, unknown>,
  });
  return answer.body;
}

const event = {
  id: "WH-SIGN-TEST-1",
  event_type: "PAYMENT.CAPTURE.COMPLETED",
  resource: { id: "CAP-1", amount: { currency_code: "USD", value: "48.00" } },
};
const body = JSON.stringify(event);

describe("POST /api/paypal-emulator/webhooks/sign", () => {
  it("answers the headers an emulator delivery carries, which verify-webhook-signature accepts", async () => {
    const headers = await signed({ body });
    expect(headers).toMatchObject({
      "content-type": "application/json",
      "paypal-auth-algo": "SHA256withRSA",
      "paypal-cert-url": expect.stringMatching(
        /^http:\/\/localhost:2999\/api\/mock\/v1\/notifications\/certs\/CERT-/,
      ),
      "paypal-transmission-id": expect.stringMatching(/^[0-9a-f-]{36}$/),
      "paypal-transmission-time": expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      "x-paypal-emulator-webhook-id": "WH-MOCK-EP-EMULATOR",
    });
    expect(await verdict(headers, body)).toEqual({
      verification_status: "SUCCESS",
    });
  });

  it("signs one changed byte as a different delivery: the original signature fails it", async () => {
    const headers = await signed({ body });
    const changed = body.replace("48.00", "49.00");
    expect(await verdict(headers, changed)).toEqual({
      verification_status: "FAILURE",
    });
  });

  it("signs as the webhook id it is given, and the emulator's own id then fails", async () => {
    const headers = await signed({ body, webhookId: "WH-MY-ENDPOINT" });
    expect(headers["x-paypal-emulator-webhook-id"]).toBe("WH-MY-ENDPOINT");
    expect(await verdict(headers, body)).toEqual({
      verification_status: "SUCCESS",
    });
    expect(await verdict(headers, body, "WH-MOCK-EP-EMULATOR")).toEqual({
      verification_status: "FAILURE",
    });
  });

  it("gives every signing its own transmission id", async () => {
    const [first, second] = await Promise.all([
      signed({ body }),
      signed({ body }),
    ]);
    expect(first["paypal-transmission-id"]).not.toBe(
      second["paypal-transmission-id"],
    );
  });

  it("signs a body of exactly the byte limit, counted in UTF-8 bytes", async () => {
    // 999,996 ASCII bytes plus two 2-byte characters: 1,000,000 bytes in
    // 999,998 characters.
    const atLimit = `${"a".repeat(999_996)}éé`;
    const res = await post({ body: atLimit });
    expect(res.status).toBe(200);
  });

  it.each([
    [
      "a body that is not JSON",
      "not json",
      /^Send a JSON body naming the body to sign/,
    ],
    ["a JSON array", [], /^Send a JSON object naming the body to sign/],
    ["an unknown field", { body, extra: true }, /^Unknown field "extra"/],
    [
      "no body field",
      { webhookId: "WH-1" },
      /^body must be the delivery body as a string/,
    ],
    [
      "a body that is an object",
      { body: event },
      /^body must be the delivery body as a string/,
    ],
    ["an empty body", { body: "" }, /^body is empty/],
    [
      "a body one byte over the limit",
      { body: `${"a".repeat(999_997)}éé` },
      /^body is 1000001 bytes, and PayPal Emulator signs at most 1000000/,
    ],
    [
      "a webhook id with a separator in it",
      { body, webhookId: "WH|1" },
      /^webhookId must be a webhook id/,
    ],
    [
      "an empty webhook id",
      { body, webhookId: "" },
      /^webhookId must be a webhook id/,
    ],
  ])("refuses %s with a 400 and signs nothing", async (_, request, message) => {
    const res = await post(request);
    expect(res.status).toBe(400);
    const refusal = (await res.json()) as { name: string; message: string };
    expect(refusal.name).toBe("PAYPAL_EMULATOR_BAD_REQUEST");
    expect(refusal.message).toMatch(message);
    expect(refusal.message).toMatch(/Nothing was signed\.$/);
  });

  it("refuses a page on another origin with 403 before signing anything", async () => {
    const res = await post({ body }, { origin: "https://evil.example.com" });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      name: "PAYPAL_EMULATOR_FORBIDDEN_ORIGIN",
    });
  });

  it("answers 500 with the cause when the signing key cannot be written", async () => {
    // The key is made on first use, in the data directory. A file where the
    // directory's parent should be makes that fail with ENOTDIR, the way an
    // unwritable or mistyped data directory does.
    const blocker = join(dir, "not-a-directory");
    writeFileSync(blocker, "");
    vi.stubEnv("PAYPAL_EMULATOR_DATA_DIR", join(blocker, "data"));
    const { resetSigningMaterialCache } = await import("@/lib/emulator/cert");
    resetSigningMaterialCache();
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await post({ body });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({
        name: "PAYPAL_EMULATOR_SIGN_FAILED",
        message: expect.stringMatching(
          /^Signing failed: ENOTDIR: .+\. Check that the data directory is writable, then try again\.$/,
        ),
      });
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      resetSigningMaterialCache();
    }
  });
});
