import {
  createHash,
  createHmac,
  createVerify,
  X509Certificate,
} from "node:crypto";
import crc32 from "buffer-crc32";
import { createClient } from "@libsql/client";
import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { expectNoSeriousA11yViolations, fitToViewport } from "./support/axe";
import { E2E_DATA_DIRS } from "./support/data-dirs.mjs";
import { MOCK, PROXY, authed, capturedOrder } from "./support/api";
import { SAMPLE_EVENTS } from "@/lib/sample-ids";

/**
 * Offline webhook signature verification — both schemes, over HTTP, against a
 * running PayPal Emulator.
 *
 * The emulator's verify-webhook-signature endpoint does real work, and
 * emulator deliveries now carry PayPal's own certificate signature. This spec
 * pins both documented contracts by reimplementing them the way a curious
 * integrator would — the HMAC from lib/emulator/signature.ts, and PayPal's
 * `SHA256withRSA` over
 * `transmission_id|transmission_time|webhook_id|crc32(body)` — then proves
 * tampering is caught either way.
 *
 * It rides the "forward" server (playwright.config.ts): a delivery is only
 * stamped as verified by the developer's handler when a forward to that
 * handler carried its transmission id (#1268), and this is the server whose
 * deliveries go somewhere, the recording sink.
 */

const SIGNING_KEY = "paypal-emulator-offline-signing-key";

/** This project's PayPal Emulator server writes here (see e2e/support/data-dirs.mjs). */
const DATA_DIR = E2E_DATA_DIRS.forward;

function sign(
  transmissionId: string,
  transmissionTime: string,
  rawBody: string,
): string {
  const bodyHash = createHash("sha256").update(rawBody).digest("hex");
  return createHmac("sha256", SIGNING_KEY)
    .update(`${transmissionId}|${transmissionTime}|${bodyHash}`)
    .digest("hex");
}

/**
 * All seven fields are required, like real PayPal — `auth_algo`, `cert_url`
 * and `webhook_id` are the three the offline check does not read, but a
 * request that omits them is refused before it gets that far.
 */
async function verify(
  request: APIRequestContext,
  fields: Record<string, unknown>,
): Promise<string> {
  const res = await request.post(
    `${MOCK}/v1/notifications/verify-webhook-signature`,
    {
      headers: await authed(request),
      data: {
        auth_algo: "SHA256withRSA",
        cert_url: "https://api.sandbox.paypal.com/v1/notifications/certs/mock",
        webhook_id: "offline",
        ...fields,
      },
    },
  );
  expect(res.status()).toBe(200);
  return ((await res.json()) as { verification_status: string })
    .verification_status;
}

test.describe("Offline webhook signature verification", () => {
  const event = {
    id: "WH-MOCK-verify-1",
    event_type: "PAYMENT.CAPTURE.COMPLETED",
    resource_type: "capture",
    resource: {
      id: "CAP-VERIFY1",
      status: "COMPLETED",
      amount: { value: "50.00", currency_code: "USD" },
    },
  };
  const transmissionId = "verify-tx-001";
  const transmissionTime = "2026-08-20T12:00:00Z";
  const validSig = sign(
    transmissionId,
    transmissionTime,
    JSON.stringify(event),
  );

  test("an untampered delivery verifies SUCCESS", async ({ request }) => {
    const status = await verify(request, {
      transmission_id: transmissionId,
      transmission_time: transmissionTime,
      transmission_sig: validSig,
      webhook_event: event,
    });
    expect(status).toBe("SUCCESS");
  });

  test("a tampered payload verifies FAILURE", async ({ request }) => {
    const tampered = {
      ...event,
      resource: {
        ...event.resource,
        amount: { value: "5000.00", currency_code: "USD" },
      },
    };
    const status = await verify(request, {
      transmission_id: transmissionId,
      transmission_time: transmissionTime,
      transmission_sig: validSig,
      webhook_event: tampered,
    });
    expect(status).toBe("FAILURE");
  });

  test("a swapped transmission id or timestamp verifies FAILURE", async ({
    request,
  }) => {
    expect(
      await verify(request, {
        transmission_id: "some-other-delivery",
        transmission_time: transmissionTime,
        transmission_sig: validSig,
        webhook_event: event,
      }),
    ).toBe("FAILURE");

    expect(
      await verify(request, {
        transmission_id: transmissionId,
        transmission_time: "2026-08-21T00:00:00Z",
        transmission_sig: validSig,
        webhook_event: event,
      }),
    ).toBe("FAILURE");
  });

  test("a forged signature verifies FAILURE", async ({ request }) => {
    const status = await verify(request, {
      transmission_id: transmissionId,
      transmission_time: transmissionTime,
      transmission_sig: "f".repeat(64),
      webhook_event: event,
    });
    expect(status).toBe("FAILURE");
  });

  test("the seeded sample events carry valid signatures", async ({ page }) => {
    // The drawer surfaces the verification state; a seeded event replayed
    // against the emulator would verify — its headers are signed over its
    // exact stored body. Spot-check via the UI copy for synthetic events.
    await page.goto(
      `/dashboard/webhooks?event=${SAMPLE_EVENTS.captureCompleted}`,
    );
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText(/signed with PayPal Emulator.s offline key/),
    ).toBeVisible();
  });
});

// ─── PayPal's certificate scheme ────────────────────────────────────────────

interface StoredDelivery {
  id: string;
  headers: Record<string, string>;
  rawBody: string;
}

/**
 * The emulator delivery whose body mentions `needle`, read from the server's
 * own database — the only place the delivered BYTES and the headers signed
 * over them survive together. (webhook-forward-policy.spec.ts reads the same
 * file for the same reason.) `WH-MOCK-` keeps seeded fixtures out of it: they
 * carry the HMAC, not a certificate signature.
 *
 * Emission is fire-and-forget, so this polls.
 */
async function emulatorDelivery(needle: string): Promise<StoredDelivery> {
  const db = createClient({ url: `file:${DATA_DIR}/offline.db` });
  let found: StoredDelivery | null = null;
  await expect
    .poll(
      async () => {
        const rows = await db.execute({
          sql: `SELECT id, headers, raw_body FROM webhook_events
                 WHERE id LIKE 'WH-MOCK-%' AND raw_body LIKE ?
                 ORDER BY received_at DESC LIMIT 1`,
          args: [`%${needle}%`],
        });
        const row = rows.rows[0];
        if (!row) return false;
        const headers = JSON.parse(String(row.headers)) as Record<
          string,
          string
        >;
        found = {
          id: String(row.id),
          headers,
          rawBody: String(row.raw_body),
        };
        return true;
      },
      { timeout: 10_000 },
    )
    .toBe(true);
  return found!;
}

/**
 * PayPal's self-verification method, written from the docs: fetch the
 * certificate the delivery names, rebuild the signed string, check the
 * signature. No PayPal Emulator code involved — `crc32` is PayPal's own dependency and
 * the certificate arrives over HTTP.
 */
async function verifyLikePayPal(
  request: APIRequestContext,
  delivery: { headers: Record<string, string>; rawBody: string },
  webhookId: string,
): Promise<boolean> {
  const certRes = await request.get(delivery.headers["paypal-cert-url"]!);
  expect(certRes.ok()).toBe(true);
  const certPem = await certRes.text();

  const crc = parseInt("0x" + crc32(delivery.rawBody).toString("hex"));
  const message = `${delivery.headers["paypal-transmission-id"]}|${delivery.headers["paypal-transmission-time"]}|${webhookId}|${crc}`;
  const verifier = createVerify("SHA256");
  verifier.update(message);
  return verifier.verify(
    certPem,
    Buffer.from(delivery.headers["paypal-transmission-sig"]!, "base64"),
  );
}

/** `CERT-8hex-8hex-8hex`, the id a certificate is served under. */
function certIdOf(certPem: string): string {
  const print = createHash("sha256")
    .update(new X509Certificate(certPem).raw)
    .digest("hex");
  return `CERT-${print.slice(0, 8)}-${print.slice(8, 16)}-${print.slice(16, 24)}`;
}

test.describe("Certificate-based verification — PayPal's own method", () => {
  test.beforeAll(async ({ request }) => {
    // Offline PayPal Emulator seeds on the first dashboard render, and that seed
    // resets the event store — so get it over with before firing anything.
    expect((await request.get("/dashboard")).ok()).toBe(true);
  });

  test("serves the signing certificate at the delivery's cert url, with no token", async ({
    request,
  }) => {
    const orderId = await capturedOrder(request);
    const delivery = await emulatorDelivery(orderId);

    const certUrl = delivery.headers["paypal-cert-url"]!;
    expect(certUrl).toContain(`${MOCK}/v1/notifications/certs/CERT-`);

    // Deliberately NO Authorization header: a handler fetches this mid-verify
    // holding no merchant credentials, exactly as with PayPal's cert CDN.
    const res = await request.get(certUrl);
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toContain("x-pem-file");

    const pem = await res.text();
    expect(new X509Certificate(pem).subject).toContain("PayPal Emulator");
    // The id in the URL is this certificate's own fingerprint.
    expect(certUrl.endsWith(certIdOf(pem))).toBe(true);
  });

  test("404s a certificate id it never issued", async ({ request }) => {
    const res = await request.get(
      `${MOCK}/v1/notifications/certs/CERT-deadbeef-deadbeef-deadbeef`,
    );
    expect(res.status()).toBe(404);
    const body = (await res.json()) as {
      name: string;
      details: Array<{ issue: string }>;
    };
    expect(body.name).toBe("RESOURCE_NOT_FOUND");
    expect(body.details[0]?.issue).toBe("INVALID_RESOURCE_ID");
  });

  test("a real emulator delivery verifies by PayPal's method, and a tampered one does not", async ({
    request,
  }) => {
    const orderId = await capturedOrder(request);
    const delivery = await emulatorDelivery(orderId);
    const webhookId = delivery.headers["x-paypal-emulator-webhook-id"]!;
    expect(delivery.headers["paypal-auth-algo"]).toBe("SHA256withRSA");

    expect(await verifyLikePayPal(request, delivery, webhookId)).toBe(true);

    // One byte of the body, and the same signature no longer checks out.
    expect(
      await verifyLikePayPal(
        request,
        {
          ...delivery,
          rawBody: delivery.rawBody.replace("COMPLETED", "DENIED"),
        },
        webhookId,
      ),
    ).toBe(false);

    // Another endpoint's id: the signed string covers it.
    expect(
      await verifyLikePayPal(request, delivery, "WH-MOCK-EP-SOMEONEELSE"),
    ).toBe(false);
  });

  test("the postback endpoint answers for a cert-signed delivery too", async ({
    request,
  }) => {
    const orderId = await capturedOrder(request);
    const delivery = await emulatorDelivery(orderId);
    const fields = {
      auth_algo: delivery.headers["paypal-auth-algo"],
      cert_url: delivery.headers["paypal-cert-url"],
      transmission_id: delivery.headers["paypal-transmission-id"],
      transmission_sig: delivery.headers["paypal-transmission-sig"],
      transmission_time: delivery.headers["paypal-transmission-time"],
      webhook_id: delivery.headers["x-paypal-emulator-webhook-id"],
      webhook_event: JSON.parse(delivery.rawBody) as unknown,
    };

    expect(await verify(request, fields)).toBe("SUCCESS");
    expect(
      await verify(request, { ...fields, webhook_id: "WH-MOCK-EP-OTHER" }),
    ).toBe("FAILURE");
    expect(
      await verify(request, {
        ...fields,
        transmission_time: "2020-01-01T00:00:00Z",
      }),
    ).toBe("FAILURE");
  });
});

// ─── The handler's verdict, stamped on the delivery (#1268) ─────────────────

test.describe("Your handler's verify call, stamped on the delivery", () => {
  // Audit the drawer at rest, as e2e/a11y.spec.ts does: in motion axe
  // measures the fading attempt rows mid-transition.
  test.use({ contextOptions: { reducedMotion: "reduce" } });

  test("an untampered postback is stamped SUCCESS, a re-serialized one FAILURE with its reason", async ({
    page,
    request,
  }) => {
    const orderId = await capturedOrder(request);
    const delivery = await emulatorDelivery(orderId);
    const event = JSON.parse(delivery.rawBody) as Record<string, unknown>;
    const postback = async (webhookEvent: unknown) =>
      request.post(`${PROXY}/v1/notifications/verify-webhook-signature`, {
        headers: await authed(request),
        data: {
          auth_algo: delivery.headers["paypal-auth-algo"],
          cert_url: delivery.headers["paypal-cert-url"],
          transmission_id: delivery.headers["paypal-transmission-id"],
          transmission_sig: delivery.headers["paypal-transmission-sig"],
          transmission_time: delivery.headers["paypal-transmission-time"],
          webhook_id: delivery.headers["x-paypal-emulator-webhook-id"],
          webhook_event: webhookEvent,
        },
      });
    const drawer = page.getByRole("dialog", { name: /Webhook event/ });
    const handler = drawer.getByTestId("handler-verification");

    // Untampered, through the recording proxy as a handler calls it.
    const ok = await postback(event);
    expect(ok.status()).toBe(200);
    expect(await ok.text()).toBe('{"verification_status":"SUCCESS"}');
    expect(ok.headers()["x-paypal-emulator-verification-reason"]).toBe(
      undefined,
    );
    await page.goto(`/dashboard/webhooks?event=${delivery.id}`);
    await expect(handler).toContainText(
      "Verified by your handler: verify-webhook-signature answered SUCCESS at",
    );

    // The same event with its keys in another order: equal JSON, other bytes.
    const failed = await postback(
      Object.fromEntries(Object.entries(event).reverse()),
    );
    expect(failed.status()).toBe(200);
    expect(await failed.text()).toBe('{"verification_status":"FAILURE"}');
    expect(failed.headers()["x-paypal-emulator-verification-reason"]).toBe(
      "body-modified",
    );
    const bodySentence =
      "webhook_event is not the body you received, byte for byte. Post it back exactly as received: parsing and re-serializing it can change it.";

    await page.goto(`/dashboard/webhooks?event=${delivery.id}`);
    await expect(handler).toContainText(
      "Your handler's verify-webhook-signature call answered FAILURE at",
    );
    await expect(handler).toContainText(bodySentence);
    // The stamped drawer, audited with the block in it.
    await fitToViewport(page, drawer);
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/webhooks with a delivery your handler's FAILURE stamped",
    );

    // The API Requests row of the FAILURE says why, above its body. ?log=
    // opens that row on load (#1336), so it is read without a click; the
    // toggle's Collapse label proves it is the open one.
    const logId = failed.headers()["x-paypal-emulator-log-id"];
    expect(logId).toBeTruthy();
    await page.goto(`/dashboard/requests?log=${logId}`);
    await expect(
      page.getByRole("button", { name: /Collapse request POST/ }),
    ).toBeVisible();
    await expect(page.getByTestId("verification-reason")).toHaveText(
      `Why FAILURE: ${bodySentence}`,
    );
  });
});
