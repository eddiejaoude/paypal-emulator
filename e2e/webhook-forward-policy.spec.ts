import {
  createHash,
  createHmac,
  createSign,
  X509Certificate,
} from "node:crypto";
import { readFileSync } from "node:fs";
import crc32 from "buffer-crc32";
import { createClient } from "@libsql/client";
import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { E2E_DATA_DIRS } from "./support/data-dirs.mjs";
import { SINK_URL } from "./support/ports";
import {
  MOCK,
  approveOrder,
  authed,
  capture,
  capturedOrder,
  createOrder,
} from "./support/api";
import { SAMPLE_CAPTURES, SAMPLE_EVENTS } from "@/lib/sample-ids";
import { at } from "@/tests/support/at";

/**
 * The fail-closed forward policy — PayPal Emulator's promise that a delivery it could
 * not authenticate never reaches the developer's app.
 *
 * Runs against a PayPal Emulator server whose PAYPAL_EMULATOR_FORWARD_URL points at a recording
 * sink (see playwright.config.ts), because "was never forwarded" can only be
 * proven from the far end: the assertions read the sink's inbox, not PayPal Emulator's
 * own account of itself.
 *
 * Every verification state PayPal Emulator can reach without real PayPal credentials is
 * covered here: paypal-emulator-signed, failed, and unverified — plus the tunnel-origin
 * refusal. The `verified` and `polled` states need PayPal (or the poller) and
 * are pinned in tests/unit/webhook-policy.test.ts and tests/unit/poller.test.ts.
 */

const ROUTE = "/api/webhooks/paypal";
const SIGNING_KEY = "paypal-emulator-offline-signing-key";

/** PayPal Emulator's documented offline scheme, reimplemented the way a user would. */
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

function envelope(id: string, eventType = "PAYMENT.CAPTURE.COMPLETED") {
  return {
    id,
    event_type: eventType,
    resource_type: "capture",
    resource: {
      id: `CAP-${id}`,
      status: "COMPLETED",
      amount: { value: "12.00", currency_code: "USD" },
    },
  };
}

interface SinkDelivery {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** Everything the sink received for this transmission id. */
async function sinkDeliveries(
  request: APIRequestContext,
  transmissionId: string,
): Promise<SinkDelivery[]> {
  const res = await request.get(`${SINK_URL}/_received`);
  expect(res.ok()).toBe(true);
  const all = (await res.json()) as SinkDelivery[];
  return all.filter(
    (d) => d.headers["paypal-transmission-id"] === transmissionId,
  );
}

/**
 * Wait for the sink's inbox to settle on a count. These deliveries arrive on
 * loopback, whose forward is queued rather than awaited because nothing
 * redelivers a loopback delivery (queueForwardStored in
 * lib/webhook-ingest.ts), so "arrived" is asserted by polling and "never
 * arrived" by polling long enough to be a claim.
 */
function expectSinkDeliveries(
  request: APIRequestContext,
  transmissionId: string,
) {
  return expect.poll(
    async () => (await sinkDeliveries(request, transmissionId)).length,
    {
      timeout: 10_000,
    },
  );
}

/**
 * POST a PayPal Emulator-signed delivery. `signedBody` signs a different body than the
 * one sent (an in-transit modification); `origin` sends the `Origin` header a
 * browser would attach, which no real delivery ever carries.
 */
async function deliver(
  request: APIRequestContext,
  opts: {
    transmissionId: string;
    signedBody?: string;
    body?: unknown;
    origin?: string;
  },
) {
  const rawBody = JSON.stringify(opts.body ?? envelope(opts.transmissionId));
  const time = new Date().toISOString();
  return request.post(ROUTE, {
    headers: {
      "content-type": "application/json",
      "paypal-transmission-id": opts.transmissionId,
      "paypal-transmission-time": time,
      "paypal-auth-algo": "SHA256withRSA",
      "paypal-transmission-sig": sign(
        opts.transmissionId,
        time,
        opts.signedBody ?? rawBody,
      ),
      ...(opts.origin ? { origin: opts.origin } : {}),
    },
    data: rawBody,
  });
}

/** This project's PayPal Emulator server writes here (see e2e/support/data-dirs.mjs). */
const DATA_DIR = E2E_DATA_DIRS.forward;

/** The id the emulator signs a delivery as with no endpoint registered. */
const EMULATOR_WEBHOOK_ID = "WH-MOCK-EP-EMULATOR";

/**
 * POST a delivery signed the way PayPal signs — `SHA256withRSA` over
 * `transmission_id|transmission_time|webhook_id|crc32(body)` — with the
 * keypair this install generated into its data dir. Written from PayPal's
 * docs rather than through PayPal Emulator's signer, so the route's verification is
 * what is under test.
 *
 * `tamper` modifies the body AFTER it is signed (an in-transit change);
 * `claimedWebhookId` states an id in the header that is not the one signed.
 */
async function deliverCertSigned(
  request: APIRequestContext,
  opts: {
    transmissionId: string;
    tamper?: (rawBody: string) => string;
    claimedWebhookId?: string;
  },
) {
  const bundle = readFileSync(`${DATA_DIR}/webhook-signing.pem`, "utf8");
  const privateKey =
    /-----BEGIN PRIVATE KEY-----[\s\S]*?-----END PRIVATE KEY-----/.exec(
      bundle,
    )![0];
  const certificate =
    /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/.exec(
      bundle,
    )![0];
  const print = createHash("sha256")
    .update(new X509Certificate(certificate).raw)
    .digest("hex");

  const rawBody = JSON.stringify(envelope(opts.transmissionId));
  const time = new Date().toISOString();
  const signer = createSign("SHA256");
  signer.update(
    `${opts.transmissionId}|${time}|${EMULATOR_WEBHOOK_ID}|${parseInt("0x" + crc32(rawBody).toString("hex"))}`,
  );

  return request.post(ROUTE, {
    headers: {
      "content-type": "application/json",
      "paypal-transmission-id": opts.transmissionId,
      "paypal-transmission-time": time,
      "paypal-transmission-sig": signer.sign(privateKey, "base64"),
      "paypal-auth-algo": "SHA256withRSA",
      "paypal-cert-url": `http://localhost:2999/api/mock/v1/notifications/certs/CERT-${print.slice(0, 8)}-${print.slice(8, 16)}-${print.slice(16, 24)}`,
      "x-paypal-emulator-webhook-id":
        opts.claimedWebhookId ?? EMULATOR_WEBHOOK_ID,
    },
    data: opts.tamper ? opts.tamper(rawBody) : rawBody,
  });
}

interface DeliveryResult {
  received: boolean;
  verification: string;
  /**
   * Whether PayPal Emulator STARTED a forward — the relay is queued, not awaited, so
   * the route cannot report whether the app accepted it. That lands on the
   * event as a forward attempt.
   */
  forwarding: boolean;
  blocked?: boolean;
  blockReason?: string;
  detail?: string;
}

/**
 * Offline PayPal Emulator seeds its sample dataset on the first dashboard render, and
 * that seed RESETS the event store. Touch the dashboard once before any
 * delivery so the seed is done — otherwise a delivery stored before it would
 * be wiped, and this suite would be testing the seeder, not the policy.
 */
test.beforeAll(async ({ request }) => {
  const res = await request.get("/dashboard");
  expect(res.ok()).toBe(true);

  // The emulator generates its signing keypair on first use; asking the cert
  // route for anything makes it exist on disk, which deliverCertSigned reads.
  // (404 — no install could ever issue that id; the point is the side effect.)
  const warmup = await request.get(
    "/api/mock/v1/notifications/certs/CERT-warmup",
  );
  expect(warmup.status()).toBe(404);
});

test.describe("Fail-closed webhook forwarding", () => {
  test("a valid PayPal Emulator-signed delivery verifies and is forwarded", async ({
    request,
  }) => {
    const id = `WH-MOCK-ok-${Date.now()}`;
    const res = await deliver(request, { transmissionId: id });
    expect(res.status()).toBe(200);

    const body = (await res.json()) as DeliveryResult;
    expect(body.verification).toBe("paypal-emulator-signed");
    expect(body.forwarding).toBe(true);
    expect(body.blocked).toBe(undefined);

    await expectSinkDeliveries(request, id).toBe(1);
    const delivered = await sinkDeliveries(request, id);
    expect(
      at(delivered, 0).headers["x-paypal-emulator-signature-verification"],
    ).toBe("paypal-emulator-signed");
    // No bypass involved, so no override marker.
    expect(at(delivered, 0).headers["x-paypal-emulator-forward-override"]).toBe(
      undefined,
    );
  });

  test("a cross-origin delivery is refused, even with a valid signature", async ({
    request,
  }) => {
    // Identical to the delivery above — which the sink DID receive — except
    // for the Origin header a browser attaches to every cross-origin send.
    // Without the gate, a loopback Host classified this as "local" and the
    // local branch forwarded it, making a drive-by page's payload arrive at
    // the developer's handler with x-paypal-emulator-forwarded: 1.
    const id = `WH-MOCK-drive-by-${Date.now()}`;
    const res = await deliver(request, {
      transmissionId: id,
      origin: "http://drive-by.example.com",
    });
    expect(res.status()).toBe(403);

    // The claim that matters: the app never saw it.
    expect(await sinkDeliveries(request, id)).toHaveLength(0);
  });

  test("a cross-origin retry cannot re-forward a delivery PayPal Emulator already holds", async ({
    request,
  }) => {
    // The retry endpoint re-sends a stored payload, so it is the drive-by's
    // best target: the event is already trusted and forwardable.
    const id = `WH-MOCK-drive-by-retry-${Date.now()}`;
    const delivered = await deliver(request, { transmissionId: id });
    expect(delivered.status()).toBe(200);
    await expectSinkDeliveries(request, id).toBe(1);

    const retry = await request.put(ROUTE, {
      headers: { origin: "http://drive-by.example.com" },
      data: { eventId: id },
    });
    expect(retry.status()).toBe(403);

    // Still exactly the one legitimate forward.
    expect(await sinkDeliveries(request, id)).toHaveLength(1);
  });

  test("a tampered PayPal Emulator-signed delivery is stored, marked failed, and NEVER forwarded", async ({
    request,
  }) => {
    const id = `WH-MOCK-tampered-${Date.now()}`;
    // Signed over a different body than the one actually sent — exactly what
    // an in-transit modification looks like.
    const res = await deliver(request, {
      transmissionId: id,
      signedBody: JSON.stringify(envelope(`${id}-original`)),
    });
    expect(res.status()).toBe(200);

    const body = (await res.json()) as DeliveryResult;
    expect(body.received).toBe(true);
    expect(body.verification).toBe("failed");
    // Nothing was even queued, which is what makes the sink check below a
    // claim rather than a race: the route decides before it answers.
    expect(body.forwarding).toBe(false);
    expect(body.blocked).toBe(true);
    expect(body.blockReason).toBe("signature-failed");
    expect(body.detail).toMatch(/forged or was modified/i);

    // The claim that matters: the app never saw it.
    expect(await sinkDeliveries(request, id)).toHaveLength(0);
  });

  // ── The certificate scheme ────────────────────────────────────────────────
  //
  // Emulator deliveries carry PayPal's own signature now (SHA256withRSA over
  // `transmission_id|transmission_time|webhook_id|crc32(body)`), so the
  // fail-closed promise has to hold for that scheme too — and the sink is
  // the only place "never reached your app" can be proven.

  test("a certificate-signed delivery verifies and is forwarded", async ({
    request,
  }) => {
    const id = `WH-MOCK-cert-ok-${Date.now()}`;
    const res = await deliverCertSigned(request, { transmissionId: id });
    expect(res.status()).toBe(200);

    const body = (await res.json()) as DeliveryResult;
    expect(body.verification).toBe("paypal-emulator-signed");
    expect(body.forwarding).toBe(true);
    expect(body.blocked).toBe(undefined);

    await expectSinkDeliveries(request, id).toBe(1);
    const [delivered] = await sinkDeliveries(request, id);
    // The webhook id the signature covers travels with the forward, so the
    // handler at the far end can verify what it was signed against.
    expect(delivered!.headers["x-paypal-emulator-webhook-id"]).toBe(
      EMULATOR_WEBHOOK_ID,
    );
    expect(delivered!.headers["paypal-auth-algo"]).toBe("SHA256withRSA");
  });

  test("a tampered certificate-signed delivery is marked failed and NEVER forwarded", async ({
    request,
  }) => {
    const id = `WH-MOCK-cert-tampered-${Date.now()}`;
    const res = await deliverCertSigned(request, {
      transmissionId: id,
      // Signed over the original, sent modified: an in-transit change.
      tamper: (rawBody) => rawBody.replace("COMPLETED", "DENIED"),
    });
    expect(res.status()).toBe(200);

    const body = (await res.json()) as DeliveryResult;
    expect(body.verification).toBe("failed");
    expect(body.forwarding).toBe(false);
    expect(body.blockReason).toBe("signature-failed");
    expect(await sinkDeliveries(request, id)).toHaveLength(0);
  });

  test("a delivery claiming another endpoint's webhook id is failed, not forwarded", async ({
    request,
  }) => {
    // The webhook id is inside the signed string, so restating it in the
    // header cannot launder a delivery signed for a different endpoint.
    const id = `WH-MOCK-cert-wrongid-${Date.now()}`;
    const res = await deliverCertSigned(request, {
      transmissionId: id,
      claimedWebhookId: "WH-MOCK-EP-SOMEONEELSE",
    });
    expect(res.status()).toBe(200);

    const body = (await res.json()) as DeliveryResult;
    expect(body.verification).toBe("failed");
    expect(await sinkDeliveries(request, id)).toHaveLength(0);
  });

  test("retrying a rejected delivery is refused, so it cannot be forwarded later", async ({
    request,
  }) => {
    const id = `WH-MOCK-retry-${Date.now()}`;
    await deliver(request, {
      transmissionId: id,
      signedBody: "{}",
    });

    const retry = await request.put(ROUTE, { data: { eventId: id } });
    expect(retry.status()).toBe(403);
    const refusal = (await retry.json()) as {
      name: string;
      message: string;
      blockReason: string;
    };
    // One envelope across app/api since #182: `{ name, message }`, plus the
    // fields this endpoint's own client acts on.
    expect(refusal.name).toBe("PAYPAL_EMULATOR_FORWARD_BLOCKED");
    expect(refusal.message).toBeTruthy();
    expect(refusal.blockReason).toBe("signature-failed");
    expect(await sinkDeliveries(request, id)).toHaveLength(0);
  });

  test("an unsigned LOCAL delivery still forwards — loopback is inside the trust boundary", async ({
    request,
  }) => {
    const id = `e2e-local-unsigned-${Date.now()}`;
    const res = await request.post(ROUTE, {
      headers: { "paypal-transmission-id": id },
      data: envelope(id, "PAYMENT.CAPTURE.REFUNDED"),
    });
    expect(res.status()).toBe(200);

    const body = (await res.json()) as DeliveryResult;
    expect(body.verification).toBe("unverified");
    expect(body.forwarding).toBe(true);
    await expectSinkDeliveries(request, id).toBe(1);
  });

  test("an emulator delivery carries the same PayPal Emulator forward headers", async ({
    request,
  }) => {
    // The emulator is the third delivery path (tunnel and poll being the
    // others) and it used to hand the app a bare set of paypal-* headers —
    // no x-paypal-emulator-forwarded, no x-paypal-emulator-signature-verification — so a
    // handler that branches on them treated offline events as un-PayPal Emulator
    // traffic. Capturing an emulator order is the shortest route to a real
    // emulator delivery.
    // The local emulator, answering this test's own request — the shape is
    // fixed by e2e/emulator-api.spec.ts, not by anything external.
    const orderId = await capturedOrder(request, { amount: "31.00" });

    // The emulator fires the webhook alongside its response, not inside it.
    let delivery: SinkDelivery | undefined;
    await expect(async () => {
      const res = await request.get(`${SINK_URL}/_received`);
      const all = (await res.json()) as SinkDelivery[];
      delivery = all.find(
        (d) =>
          d.headers["x-paypal-emulator-mock"] === "1" &&
          d.body.includes(orderId),
      );
      expect(delivery).toBeDefined();
    }).toPass({ timeout: 10_000 });

    const headers = delivery!.headers;
    expect(headers["x-paypal-emulator-forwarded"]).toBe("1");
    expect(headers["x-paypal-emulator-signature-verification"]).toBe(
      "paypal-emulator-signed",
    );
    // The emulator marker survives the shared builder, so a handler can still
    // tell a simulated event from a real one.
    expect(headers["x-paypal-emulator-mock"]).toBe("1");
    // PayPal's own signature headers still come through, so the handler can
    // verify the delivery against the emulator's verify endpoint.
    expect(headers["paypal-transmission-id"]).toMatch(/^WH-MOCK-/);
    expect(headers["paypal-transmission-sig"]).toBeTruthy();
    expect(headers["paypal-transmission-time"]).toBeTruthy();
    expect(headers["paypal-auth-algo"]).toBe("SHA256withRSA");
  });

  test("a PATCHed order's capture is delivered at the PATCHED amount", async ({
    request,
  }) => {
    // The other half of issue #43: a patched amount is only real if it
    // reaches the developer's handler. It has to survive the store, the
    // capture and the event builder, and the sink is the only place that can
    // say it did.
    const created = await createOrder(request, { amount: "25.00" });
    const patched = await request.patch(
      `${MOCK}/v2/checkout/orders/${created.id}`,
      {
        headers: await authed(request),
        data: [
          {
            op: "replace",
            path: "/purchase_units/@reference_id=='default'/amount",
            value: { currency_code: "USD", value: "44.00" },
          },
        ],
      },
    );
    expect(patched.status()).toBe(204);

    await approveOrder(request, created.id);
    expect((await capture(request, created.id)).status()).toBe(201);

    let delivery: SinkDelivery | undefined;
    await expect(async () => {
      const res = await request.get(`${SINK_URL}/_received`);
      const all = (await res.json()) as SinkDelivery[];
      delivery = all.find(
        (d) =>
          d.headers["x-paypal-emulator-mock"] === "1" &&
          d.body.includes(created.id),
      );
      expect(delivery).toBeDefined();
    }).toPass({ timeout: 10_000 });

    const envelope = JSON.parse(delivery!.body) as {
      event_type: string;
      resource: { amount: { value: string; currency_code: string } };
    };
    expect(envelope.event_type).toBe("PAYMENT.CAPTURE.COMPLETED");
    // 44.00, never the 25.00 the order was created with.
    expect(envelope.resource.amount).toEqual({
      currency_code: "USD",
      value: "44.00",
    });
  });

  test("an order capture delivers PAYMENT.CAPTURE.COMPLETED, then CHECKOUT.ORDER.COMPLETED naming the order (#1267)", async ({
    request,
  }) => {
    const orderId = await capturedOrder(request, { amount: "32.00" });

    // The sink records in arrival order; the emulator sends the two one
    // after the other, so the capture's event always lands first.
    let types: string[] = [];
    let bodies: Array<{
      event_type: string;
      resource_type: string;
      resource: Record<string, unknown>;
    }> = [];
    await expect(async () => {
      const res = await request.get(`${SINK_URL}/_received`);
      const all = (await res.json()) as SinkDelivery[];
      bodies = all
        .filter(
          (d) =>
            d.headers["x-paypal-emulator-mock"] === "1" &&
            d.body.includes(orderId),
        )
        .map((d) => JSON.parse(d.body) as (typeof bodies)[number]);
      types = bodies.map((b) => b.event_type);
      expect(types).toHaveLength(2);
    }).toPass({ timeout: 10_000 });

    expect(types).toEqual([
      "PAYMENT.CAPTURE.COMPLETED",
      "CHECKOUT.ORDER.COMPLETED",
    ]);
    const [captured, completed] = [at(bodies, 0), at(bodies, 1)];
    expect(completed.resource_type).toBe("checkout-order");
    expect(completed.resource.id).toBe(orderId);
    expect(completed.resource.status).toBe("COMPLETED");
    const units = completed.resource.purchase_units as Array<{
      payments: { captures: Array<Record<string, unknown>> };
    }>;
    const inner = at(at(units, 0).payments.captures, 0);
    expect(inner.id).toBe(captured.resource.id);
    expect(inner.amount).toEqual(captured.resource.amount);
  });

  test("the Test Lab simulator fires CHECKOUT.ORDER.COMPLETED with the order, not a capture, as its resource (#1267)", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandbox?tab=webhooks");
    await page
      .getByLabel("Event type")
      .selectOption("CHECKOUT.ORDER.COMPLETED");
    await page.getByRole("button", { name: "Send mock event" }).click();
    const response = page.getByRole("region", { name: "Response" });
    await expect(
      response.getByText("Webhook Simulator", { exact: true }),
    ).toBeVisible();

    await response.getByRole("button", { name: /Request body/ }).click();
    const sent = response.getByRole("group", { name: "Request body" });
    await expect(sent).toContainText(
      '"event_type": "CHECKOUT.ORDER.COMPLETED"',
    );
    await expect(sent).toContainText('"resource_type": "checkout-order"');
    await expect(sent).toContainText('"captures": [');

    // The handler coverage report tracks it, with the simulator preseeded.
    await page.goto("/dashboard/webhooks");
    const coverage = page.locator("section", {
      has: page.getByRole("heading", { name: "Handler Coverage" }),
    });
    await expect(
      coverage.locator(
        '[data-testid="coverage-chip"][data-type="CHECKOUT.ORDER.COMPLETED"]',
      ),
    ).toHaveAttribute(
      "href",
      "/dashboard/sandbox?simulate=CHECKOUT.ORDER.COMPLETED",
    );
  });

  test("a tunnel-origin delivery is refused before anything can be forwarded", async ({
    request,
  }) => {
    const id = `e2e-tunnel-${Date.now()}`;
    const res = await request.post(ROUTE, {
      headers: {
        host: "e2e-forward.trycloudflare.com",
        "paypal-transmission-id": id,
      },
      data: envelope(id),
    });
    // No tunnel webhook is registered, so the route never even reads it.
    expect(res.status()).toBe(404);
    expect(await sinkDeliveries(request, id)).toHaveLength(0);
  });

  test("replays of a rejected delivery are still deduped", async ({
    request,
  }) => {
    const id = `WH-MOCK-replay-${Date.now()}`;
    const signedBody = "{}";
    await deliver(request, { transmissionId: id, signedBody });
    const replay = await deliver(request, { transmissionId: id, signedBody });

    expect(((await replay.json()) as { duplicate?: boolean }).duplicate).toBe(
      true,
    );
    expect(await sinkDeliveries(request, id)).toHaveLength(0);
  });

  test("the feed shows a rejected delivery with its reason, and offers no retry", async ({
    request,
    page,
  }) => {
    const id = `WH-MOCK-ui-${Date.now()}`;
    await deliver(request, {
      transmissionId: id,
      signedBody: "{}",
      body: envelope(id, "PAYMENT.CAPTURE.DENIED"),
    });

    await page.goto(`/dashboard/webhooks?event=${encodeURIComponent(id)}`);
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();

    // Four independent states, all shown.
    await expect(
      dialog.getByText("1. Received", { exact: true }),
    ).toBeVisible();
    await expect(
      dialog.getByText("2. Verified", { exact: true }),
    ).toBeVisible();
    await expect(
      dialog.getByText("3. Forwarded", { exact: true }),
    ).toBeVisible();
    await expect(
      dialog.getByText("4. Processed", { exact: true }),
    ).toBeVisible();

    // ...saying what actually happened, with the reason.
    await expect(dialog.getByText("BLOCKED")).toBeVisible();
    await expect(dialog.getByText("FAILED", { exact: true })).toBeVisible();
    await expect(dialog.getByTestId("forward-rejection")).toContainText(
      "Not forwarded to your app",
    );
    await expect(dialog.getByText("Not applied")).toBeVisible();

    // Nothing here claims a successful delivery, and retry is disabled.
    const retry = dialog.getByRole("button", { name: /Retry forward/ });
    await expect(retry).toBeDisabled();
    await expect(dialog.getByText(/Retry is disabled/)).toBeVisible();

    await page.keyboard.press("Escape");
  });

  test("blocked deliveries are counted apart from handler failures", async ({
    request,
    page,
  }) => {
    const id = `WH-MOCK-stats-${Date.now()}`;
    await deliver(request, { transmissionId: id, signedBody: "{}" });

    await page.goto("/dashboard/webhooks");
    const blockedTile = page
      .locator("div")
      .filter({ hasText: /^Blocked/ })
      .first();
    await expect(blockedTile).toBeVisible();
    // The row itself is tagged in the feed.
    await expect(
      page.getByRole("row", { name: new RegExp(id) }).first(),
    ).toContainText("not forwarded");
  });

  test("with a forward target, coverage reports rows and the rate follows the sink", async ({
    request,
    page,
  }) => {
    // The offline suite has no PAYPAL_EMULATOR_FORWARD_URL, so it only ever sees the
    // coverage zero-state. This server has one, and the sink answers 200 to
    // everything — so the measured side of the shared definition
    // (lib/webhook-health) can only be proven here.
    const id = `WH-MOCK-covered-${Date.now()}`;
    await deliver(request, { transmissionId: id });
    await expectSinkDeliveries(request, id).toBe(1);

    await page.goto("/dashboard/webhooks");
    const coverage = page.locator("section", {
      has: page.getByRole("heading", { name: "Handler Coverage" }),
    });
    // Rows, not the zero-state.
    await expect(
      coverage.getByText(/Coverage needs somewhere to deliver/),
    ).toHaveCount(0);
    // Collapsed, the report is a chip strip: one chip per tracked type,
    // carrying the verdict and the same simulator preseed its card does
    // (#103). The cards stay behind the disclosure.
    const chips = coverage.getByTestId("coverage-chip");
    // The catalogue's SIZE is not the claim here — TRACKED_EVENTS grows with
    // every API the emulator gains, and pinning the number only dated this
    // test. What must hold is that the strip and the headline count the SAME
    // catalogue: a headline reading "of 22" over 34 chips is the real bug.
    // (lib/coverage is server-only, so the count is read off the page.)
    //
    // The numberless headline is awaited FIRST: `count()` takes one snapshot
    // and does not retry, so counting before the panel has rendered reads 0.
    await expect(coverage.getByText(/event types covered/)).toBeVisible();
    const trackedCount = await chips.count();
    expect(trackedCount).toBeGreaterThan(10);
    await expect(
      coverage.getByText(new RegExp(`of ${trackedCount} event types covered`)),
    ).toBeVisible();
    const captureChip = coverage.locator(
      '[data-testid="coverage-chip"][data-type="PAYMENT.CAPTURE.COMPLETED"]',
    );
    await expect(captureChip).toHaveAttribute("data-status", "covered");
    await expect(captureChip).toHaveAttribute(
      "href",
      "/dashboard/sandbox?simulate=PAYMENT.CAPTURE.COMPLETED",
    );

    const captureRow = coverage
      .getByTestId("coverage-row")
      .filter({ hasText: "PAYMENT.CAPTURE.COMPLETED" });
    await expect(captureRow).toBeHidden();
    await coverage.getByText("Show per-type detail").click();
    await expect(
      captureRow.getByText("Covered", { exact: true }),
    ).toBeVisible();

    // Same definition, same rows: every delivery the sink got answered 2xx,
    // and the seeded samples are excluded rather than averaged in.
    await expect(
      page.getByText(/100% handler acceptance · last \d+ real deliver/),
    ).toBeVisible();

    // The Overview headline is the same measurement, not a second one.
    await page.goto("/dashboard");
    // The card, not the anchor: #329 made the card's link an overlay so the
    // definition button is not nested inside it.
    const acceptance = page.getByTestId("stat-card").filter({
      has: page.getByText("Handler Acceptance"),
    });
    await expect(acceptance).toContainText("100%");
    await expect(acceptance).toContainText(/Last \d+ real deliver/);
  });

  test("re-seeding the samples keeps deliveries PayPal Emulator already received", async ({
    request,
    page,
  }) => {
    // The offline "Reload samples" action re-runs the seeder. It used to wipe
    // the event store outright, silently destroying every received delivery —
    // including tunnel and poll deliveries PayPal can never re-send.
    const id = `WH-MOCK-reseed-${Date.now()}`;
    await deliver(request, { transmissionId: id });

    // An emulator order gives the reseed something observable to destroy, so
    // this test can prove the seed actually ran rather than assuming it did.
    const order = await request.post("/api/mock/v2/checkout/orders", {
      headers: await authed(request),
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "77.00" } }],
      },
    });
    expect(order.status()).toBe(201);
    const orderId = ((await order.json()) as { id: string }).id;

    await page.goto("/dashboard");
    await page.getByRole("button", { name: "Sample data" }).click();
    await page.getByRole("button", { name: "Reload samples" }).click();

    // The order is gone — the samples really were reloaded.
    await page.goto(`/dashboard/payments?q=${encodeURIComponent(orderId)}`);
    await expect(page.getByText(orderId)).toHaveCount(0);

    // ...and the delivery survived it, with its state intact.
    await page.goto(`/dashboard/webhooks?event=${encodeURIComponent(id)}`);
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText("PayPal Emulator-signed").first(),
    ).toBeVisible();
    await expect(
      dialog.getByText("This event could not be loaded", { exact: false }),
    ).toHaveCount(0);
    await page.keyboard.press("Escape");

    // The seeded samples are back too — a refresh, not a purge.
    await page.goto(
      `/dashboard/webhooks?event=${SAMPLE_EVENTS.captureCompleted}`,
    );
    await expect(page.getByRole("dialog")).toContainText(
      SAMPLE_CAPTURES.chenCaptured,
    );
  });

  test("a delivery migrated from an older PayPal Emulator cannot be retried into the app", async ({
    request,
    page,
  }) => {
    // Rows written before item #3 have no origin and no block reason — NULL
    // in both columns after migration. Written straight into the server's
    // database file, because that is exactly the state an upgrade produces
    // and no HTTP path can create it.
    const id = `legacy-failed-${Date.now()}`;
    const db = createClient({ url: `file:${DATA_DIR}/offline.db` });
    await db.execute({
      sql: `INSERT INTO webhook_events
              (id, type, received_at, headers, raw_body, forwarded,
               attempts, verification)
            VALUES (?, ?, ?, ?, ?, 0, '[]', 'failed')`,
      args: [
        id,
        "PAYMENT.CAPTURE.COMPLETED",
        new Date().toISOString(),
        JSON.stringify({ "paypal-transmission-id": id }),
        JSON.stringify({
          id: `WH-${id}`,
          event_type: "PAYMENT.CAPTURE.COMPLETED",
        }),
      ],
    });
    db.close();

    // The hole this closes: the retry route must recompute the decision, not
    // read the (NULL) stored reason and conclude "nothing refused this".
    const retry = await request.put(ROUTE, { data: { eventId: id } });
    expect(retry.status()).toBe(403);
    const refusal = (await retry.json()) as {
      blockReason: string;
      origin: string;
      verification: string;
    };
    expect(refusal.blockReason).toBe("signature-failed");
    expect(refusal.verification).toBe("failed");
    expect(refusal.origin).toBe("unknown");
    expect(await sinkDeliveries(request, id)).toHaveLength(0);

    // And its processing history is reported as unknown, not as "not applied".
    await page.goto(`/dashboard/webhooks?event=${encodeURIComponent(id)}`);
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("History unavailable")).toBeVisible();
    await page.keyboard.press("Escape");
  });

  test("a migrated unverified delivery of unknown origin also stays blocked", async ({
    request,
  }) => {
    const id = `legacy-unverified-${Date.now()}`;
    const db = createClient({ url: `file:${DATA_DIR}/offline.db` });
    await db.execute({
      sql: `INSERT INTO webhook_events
              (id, type, received_at, headers, raw_body, forwarded,
               attempts, verification)
            VALUES (?, ?, ?, '{}', '{}', 0, '[]', 'unverified')`,
      args: [id, "PAYMENT.CAPTURE.COMPLETED", new Date().toISOString()],
    });
    db.close();

    // Unverified is only safe when PayPal Emulator knows it came from loopback. For a
    // row that predates origin tracking, it does not.
    const retry = await request.put(ROUTE, { data: { eventId: id } });
    expect(retry.status()).toBe(403);
    expect(((await retry.json()) as { blockReason: string }).blockReason).toBe(
      "unverified-unknown-origin",
    );
    expect(await sinkDeliveries(request, id)).toHaveLength(0);
  });

  test("the health page reports the fail-closed policy", async ({ page }) => {
    await page.goto("/dashboard/health");
    await expect(page.getByText("Webhook forward policy")).toBeVisible();
    await expect(page.getByText(/Fail-closed/)).toBeVisible();
    // No bypass on this server, so no warning banner anywhere.
    await expect(page.getByText(/BYPASSED/)).toHaveCount(0);
  });
});
