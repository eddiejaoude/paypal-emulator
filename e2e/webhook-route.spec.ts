import {
  createHash,
  createHmac,
  createSign,
  X509Certificate,
} from "node:crypto";
import { readFileSync } from "node:fs";
import crc32 from "buffer-crc32";
import { test, expect } from "./support/coverage-fixture";
import { E2E_DATA_DIRS } from "./support/data-dirs.mjs";

/**
 * The tunnel-facing webhook route: storage, dedupe by PayPal event id,
 * body-size cap, the UI-driven retry endpoint's validation — and which of the
 * two local signing schemes it accepts.
 *
 * @route /api/webhooks/paypal
 */

const ROUTE = "/api/webhooks/paypal";

/** This project's PayPal Emulator server writes here (see e2e/support/data-dirs.mjs). */
const DATA_DIR = E2E_DATA_DIRS.offline;

/** PayPal Emulator's documented offline HMAC, as a poll-mode forward carries it. */
function hmacSign(
  transmissionId: string,
  transmissionTime: string,
  rawBody: string,
): string {
  return createHmac("sha256", "paypal-emulator-offline-signing-key")
    .update(
      `${transmissionId}|${transmissionTime}|${createHash("sha256").update(rawBody).digest("hex")}`,
    )
    .digest("hex");
}

/**
 * PayPal's certificate scheme, signed with THIS install's key — the emulator
 * generated it into the data dir, and the cert route serves its public half.
 * Written from the docs rather than through PayPal Emulator's own signer, so what is
 * exercised is the receive path's verification, not a round trip.
 */
function certSign(fields: {
  transmissionId: string;
  transmissionTime: string;
  webhookId: string;
  rawBody: string;
}): { sig: string; certUrl: string } {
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

  const crc = parseInt("0x" + crc32(fields.rawBody).toString("hex"));
  const signer = createSign("SHA256");
  signer.update(
    `${fields.transmissionId}|${fields.transmissionTime}|${fields.webhookId}|${crc}`,
  );
  return {
    sig: signer.sign(privateKey, "base64"),
    certUrl: `http://localhost:2999/api/mock/v1/notifications/certs/CERT-${print.slice(0, 8)}-${print.slice(8, 16)}-${print.slice(16, 24)}`,
  };
}

function eventBody(id: string, eventType = "PAYMENT.CAPTURE.COMPLETED") {
  return {
    id,
    event_type: eventType,
    resource_type: "capture",
    resource: {
      id: `CAP-E2E-${id}`,
      status: "COMPLETED",
      amount: { value: "10.00", currency_code: "USD" },
    },
  };
}

test.describe("Webhook receive route", () => {
  // The emulator generates its signing keypair on first use. Asking the cert
  // route for anything is enough to make it exist on disk, which the
  // certificate-scheme tests below sign with. (404 — the id is not one it
  // could ever issue; the point is the side effect.)
  test.beforeAll(async ({ request }) => {
    const warmup = await request.get(
      "/api/mock/v1/notifications/certs/CERT-warmup",
    );
    expect(warmup.status()).toBe(404);
  });

  test("stores a local delivery and acknowledges it", async ({ request }) => {
    const transmissionId = `e2e-tx-${Date.now()}`;
    const res = await request.post(ROUTE, {
      headers: { "paypal-transmission-id": transmissionId },
      data: eventBody(transmissionId),
    });
    expect(res.status()).toBe(200);
    const body = (await res.json()) as { received: boolean };
    expect(body.received).toBe(true);
  });

  test("replayed transmission ids are acknowledged but not re-stored", async ({
    request,
  }) => {
    const transmissionId = `e2e-replay-${Date.now()}`;
    const first = await request.post(ROUTE, {
      headers: { "paypal-transmission-id": transmissionId },
      data: eventBody(transmissionId),
    });
    expect(((await first.json()) as { duplicate?: boolean }).duplicate).toBe(
      undefined,
    );

    const replay = await request.post(ROUTE, {
      headers: { "paypal-transmission-id": transmissionId },
      data: eventBody(transmissionId),
    });
    expect(replay.status()).toBe(200);
    const replayBody = (await replay.json()) as { duplicate?: boolean };
    expect(replayBody.duplicate).toBe(true);
  });

  test("a redelivery under a NEW transmission id is deduped by event id", async ({
    request,
    page,
  }) => {
    // PayPal re-signs every attempt, so a redelivery carries its own
    // transmission id — the row's primary key cannot recognise it. The event
    // id in the BODY is the identity that survives, and it is a UNIQUE index,
    // so the second attempt is acknowledged and stored nowhere.
    const eventId = `e2e-event-${Date.now()}`;
    const first = await request.post(ROUTE, {
      headers: { "paypal-transmission-id": `tx-1-${eventId}` },
      data: eventBody(eventId),
    });
    expect(first.status()).toBe(200);
    expect(((await first.json()) as { duplicate?: boolean }).duplicate).toBe(
      undefined,
    );

    const redelivery = await request.post(ROUTE, {
      headers: { "paypal-transmission-id": `tx-2-${eventId}` },
      data: eventBody(eventId),
    });
    expect(redelivery.status()).toBe(200);
    expect(
      ((await redelivery.json()) as { duplicate?: boolean }).duplicate,
    ).toBe(true);

    // One stored row, under the FIRST attempt's id: the redelivery left no
    // trace, so nothing downstream can forward or process it a second time.
    await page.goto(
      `/dashboard/webhooks?event=${encodeURIComponent(`tx-1-${eventId}`)}`,
    );
    await expect(page.getByRole("dialog")).toContainText(`CAP-E2E-${eventId}`);
    await page.keyboard.press("Escape");

    await page.goto(
      `/dashboard/webhooks?event=${encodeURIComponent(`tx-2-${eventId}`)}`,
    );
    await expect(
      page.getByText("This event could not be loaded", { exact: false }),
    ).toBeVisible();
  });

  test("stored events show up in the Webhooks feed with their payload", async ({
    request,
    page,
  }) => {
    const transmissionId = `e2e-ui-${Date.now()}`;
    await request.post(ROUTE, {
      headers: { "paypal-transmission-id": transmissionId },
      data: eventBody(transmissionId, "PAYMENT.CAPTURE.REFUNDED"),
    });

    await page.goto("/dashboard/webhooks");
    // #102: the feed row is a focusable row with an accessible name, not a
    // <tr role="button">.
    const row = page.getByRole("row", {
      name: new RegExp(transmissionId),
    });
    await expect(row).toBeVisible();

    // Drawer fetches the full payload on demand
    await row.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(`CAP-E2E-${transmissionId}`);
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
  });

  test("oversized bodies are rejected with 413", async ({ request }) => {
    const res = await request.post(ROUTE, {
      headers: {
        "paypal-transmission-id": `e2e-big-${Date.now()}`,
        "content-type": "application/json",
      },
      data: `{"event_type":"X","junk":"${"a".repeat(1_100_000)}"}`,
    });
    expect(res.status()).toBe(413);
    expect(await res.json()).toMatchObject({
      name: "PAYPAL_EMULATOR_PAYLOAD_TOO_LARGE",
    });
  });

  // Every refusal under app/api answers `{ name, message }` since #182 — the
  // same envelope the Origin gate returns. `name` is what a client keys on,
  // so each distinct refusal has to carry its OWN name: a single
  // PAYPAL_EMULATOR_BAD_REQUEST for all three would be no better than the `{ error }`
  // free text it replaced.
  test("retry endpoint validates its input and names each refusal", async ({
    request,
  }) => {
    // A Buffer, not a string: Playwright JSON-SERIALISES a string `data`
    // when the content type is application/json, so `data: "not json {"`
    // arrives as the valid JSON document `"not json {"` and lands on the
    // missing-eventId branch instead. Raw bytes are what makes req.json()
    // throw, which is the branch under test.
    const badJson = await request.put(ROUTE, {
      headers: { "content-type": "application/json" },
      data: Buffer.from("not json {"),
    });
    expect(badJson.status()).toBe(400);
    expect(await badJson.json()).toMatchObject({
      name: "PAYPAL_EMULATOR_INVALID_BODY",
    });

    // Valid JSON that is not an object with an eventId — the shape a
    // hand-written client gets wrong — is a different refusal.
    const notAnObject = await request.put(ROUTE, {
      headers: { "content-type": "application/json" },
      data: "just a string",
    });
    expect(notAnObject.status()).toBe(400);
    expect(await notAnObject.json()).toMatchObject({
      name: "PAYPAL_EMULATOR_MISSING_EVENT_ID",
    });

    const missingId = await request.put(ROUTE, { data: {} });
    expect(missingId.status()).toBe(400);
    expect(await missingId.json()).toMatchObject({
      name: "PAYPAL_EMULATOR_MISSING_EVENT_ID",
    });

    const unknown = await request.put(ROUTE, {
      data: { eventId: "does-not-exist" },
    });
    expect(unknown.status()).toBe(404);
    const notFound = (await unknown.json()) as {
      name: string;
      message: string;
    };
    expect(notFound.name).toBe("PAYPAL_EMULATOR_EVENT_NOT_FOUND");
    // The message names the id, which is the only way a developer staring at
    // a 404 can tell a typo from a delivery PayPal Emulator never stored.
    expect(notFound.message).toContain("does-not-exist");
  });

  test("re-verify endpoint validates its input the same way", async ({
    request,
  }) => {
    const missingId = await request.patch(ROUTE, { data: {} });
    expect(missingId.status()).toBe(400);
    expect(await missingId.json()).toMatchObject({
      name: "PAYPAL_EMULATOR_MISSING_EVENT_ID",
    });

    const unknown = await request.patch(ROUTE, {
      data: { eventId: "never-delivered" },
    });
    expect(unknown.status()).toBe(404);
    expect(await unknown.json()).toMatchObject({
      name: "PAYPAL_EMULATOR_EVENT_NOT_FOUND",
    });
  });

  // ── Both local signing schemes ────────────────────────────────────────────
  //
  // A local delivery may wear either: PayPal's certificate signature (what
  // the emulator emits now) or PayPal Emulator's offline HMAC (poll-mode forwards,
  // replayed samples). The route has to check the right one for each.
  //
  // The REJECTION side of both — tampered body, another endpoint's webhook
  // id — lives in webhook-forward-policy.spec.ts, where the sink can also
  // prove that a blocked delivery reached no handler.

  test("a certificate-signed local delivery verifies", async ({ request }) => {
    const transmissionId = `WH-MOCK-cert-${Date.now()}`;
    const transmissionTime = new Date().toISOString();
    const webhookId = "WH-MOCK-EP-EMULATOR";
    const rawBody = JSON.stringify(eventBody(`cert-${Date.now()}`));
    const { sig, certUrl } = certSign({
      transmissionId,
      transmissionTime,
      webhookId,
      rawBody,
    });

    const accepted = await request.post(ROUTE, {
      headers: {
        "content-type": "application/json",
        "paypal-transmission-id": transmissionId,
        "paypal-transmission-time": transmissionTime,
        "paypal-transmission-sig": sig,
        "paypal-auth-algo": "SHA256withRSA",
        "paypal-cert-url": certUrl,
        "x-paypal-emulator-webhook-id": webhookId,
      },
      data: rawBody,
    });
    expect(accepted.status()).toBe(200);
    expect(
      ((await accepted.json()) as { verification: string }).verification,
    ).toBe("paypal-emulator-signed");
  });

  test("the offline HMAC is still accepted — poll-mode forwards keep working", async ({
    request,
  }) => {
    const transmissionId = `PAYPAL-EMULATOR-POLL-${Date.now()}`;
    const transmissionTime = new Date().toISOString();
    const rawBody = JSON.stringify(eventBody(`hmac-${Date.now()}`));

    const res = await request.post(ROUTE, {
      headers: {
        "content-type": "application/json",
        "paypal-transmission-id": transmissionId,
        "paypal-transmission-time": transmissionTime,
        "paypal-transmission-sig": hmacSign(
          transmissionId,
          transmissionTime,
          rawBody,
        ),
        "paypal-auth-algo": "SHA256withRSA",
        // A real PayPal cert URL: same path, PayPal's host — so the route
        // must NOT read it as the emulator's certificate scheme.
        "paypal-cert-url":
          "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-360caa42",
      },
      data: rawBody,
    });
    expect(res.status()).toBe(200);
    expect(((await res.json()) as { verification: string }).verification).toBe(
      "paypal-emulator-signed",
    );
  });
});
