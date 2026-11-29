import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { FAKE_PAYPAL_URL, SINK_URL } from "./support/ports";
import { gotoDashboard } from "./support/navigation";
import { openWebhookEvent } from "./support/webhook-drawer";
import { at } from "@/tests/support/at";

/**
 * The registered-tunnel path — where PayPal's verify-webhook-signature
 * actually answers, and where every one of PayPal Emulator's verification states is
 * decided.
 *
 * This is the seam the rest of the suite cannot reach: it needs credentials,
 * a registered webhook endpoint, and control over what PayPal replies. The
 * server for this project has all three (a seeded webhook id and a fake
 * PayPal on loopback — see playwright.config.ts), so SUCCESS, FAILURE and
 * "PayPal did not answer" are all reachable, and every assertion about
 * forwarding is made at the RECORDING SINK rather than against PayPal Emulator's own
 * account of itself.
 */

const ROUTE = "/api/webhooks/paypal";
const TUNNEL_HOST = "e2e-verify.trycloudflare.com";

type Mode =
  | "SUCCESS"
  | "FAILURE"
  | "ERROR"
  | "GARBAGE"
  | "TOKEN_ERROR"
  | "INVALID"
  | "HANG";

async function setPayPalMode(
  request: APIRequestContext,
  mode: Mode,
): Promise<void> {
  const res = await request.post(`${FAKE_PAYPAL_URL}/_mode`, {
    data: { mode },
  });
  expect(res.ok()).toBe(true);
}

/** A complete, plausibly-signed PayPal delivery. */
function delivery(eventId: string, transmissionId: string) {
  return {
    headers: {
      host: TUNNEL_HOST,
      "content-type": "application/json",
      "paypal-transmission-id": transmissionId,
      "paypal-transmission-time": new Date().toISOString(),
      "paypal-transmission-sig": "ZmFrZS1zaWduYXR1cmU=",
      "paypal-cert-url":
        "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-E2E",
      "paypal-auth-algo": "SHA256withRSA",
    },
    data: JSON.stringify({
      id: eventId,
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource_type: "capture",
      resource: {
        id: `CAP-${eventId}`,
        status: "COMPLETED",
        amount: { value: "31.00", currency_code: "USD" },
      },
    }),
  };
}

interface SinkDelivery {
  headers: Record<string, string>;
  body: string;
}

/** One entry from the fake PayPal's verification log (`GET /_verifications`). */
interface VerificationRequest {
  webhook_id?: string;
  transmission_id?: string;
  eventId?: string;
  /** The verification request's raw bytes. */
  raw: string;
}

/** What the developer's app actually received, keyed by PayPal event id. */
async function sinkDeliveriesFor(
  request: APIRequestContext,
  eventId: string,
): Promise<SinkDelivery[]> {
  const res = await request.get(`${SINK_URL}/_received`);
  const all = (await res.json()) as SinkDelivery[];
  return all.filter((d) => {
    try {
      return (JSON.parse(d.body) as { id?: string }).id === eventId;
    } catch {
      return false;
    }
  });
}

/**
 * Wait for the sink's inbox to settle on a count. A tunnel delivery's forward
 * is awaited before PayPal gets its answer (#345), so a plain read after the
 * POST is already conclusive; polling stays for the few specs that assert a
 * count after something other than the delivery itself.
 */
function expectSinkDeliveriesFor(request: APIRequestContext, eventId: string) {
  return expect.poll(
    async () => (await sinkDeliveriesFor(request, eventId)).length,
    { timeout: 10_000 },
  );
}

/**
 * Script the sink's next answers for one event: a number is the status it
 * answers with, "hang" accepts the request and never answers. Every delivery
 * after the script runs out gets a 200 again.
 */
async function scriptHandler(
  request: APIRequestContext,
  eventId: string,
  answers: (number | "hang")[],
): Promise<void> {
  const res = await request.post(`${SINK_URL}/_answer`, {
    data: { eventId, answers },
  });
  expect(res.ok()).toBe(true);
}

test.describe("Tunnel deliveries with a registered webhook", () => {
  test("PayPal SUCCESS → verified, forwarded, processed", async ({
    request,
  }) => {
    await setPayPalMode(request, "SUCCESS");
    const eventId = `WH-OK-${Date.now()}`;
    const res = await request.post(ROUTE, delivery(eventId, `tx-${eventId}`));

    expect(res.status()).toBe(200);
    await expectSinkDeliveriesFor(request, eventId).toBe(1);
    const delivered = await sinkDeliveriesFor(request, eventId);
    expect(
      at(delivered, 0).headers["x-paypal-emulator-signature-verification"],
    ).toBe("verified");
    expect(at(delivered, 0).headers["x-paypal-emulator-forward-override"]).toBe(
      undefined,
    );
  });

  test("the delivered bytes are spliced into the verification request", async ({
    request,
  }) => {
    // PayPal's signature covers the BYTES it sent, so the verification
    // request has to carry those bytes. PayPal Emulator used to send
    // JSON.stringify(JSON.parse(body)), and a JSON round trip is not the
    // identity function: this body loses its whitespace, its trailing zero
    // (1.50 → 1.5) and its escape (\u00e9 → é) under one. Any of those is
    // enough to turn a genuine delivery into a FAILURE verdict.
    await setPayPalMode(request, "SUCCESS");
    const eventId = `WH-BYTES-${Date.now()}`;
    const transmissionId = `tx-${eventId}`;
    const rawBody =
      `{ "id": "${eventId}",\n` +
      `  "event_type": "PAYMENT.CAPTURE.COMPLETED",\n` +
      `  "resource": { "id": "CAP-${eventId}", "exchange_rate": 1.50 },\n` +
      `  "summary": "Caf\\u00e9" }`;

    const res = await request.post(ROUTE, {
      headers: delivery(eventId, transmissionId).headers,
      data: rawBody,
    });
    expect(res.status()).toBe(200);

    const recorded = await request.get(`${FAKE_PAYPAL_URL}/_verifications`);
    const asked = ((await recorded.json()) as VerificationRequest[]).filter(
      (v) => v.transmission_id === transmissionId,
    );
    expect(asked).toHaveLength(1);

    // The delivery appears in the verification request unchanged...
    expect(at(asked, 0).raw).toContain(rawBody);
    // ...and the request as a whole is still valid JSON PayPal can read, with
    // the endpoint id the signature covers.
    expect(at(asked, 0).eventId).toBe(eventId);
    expect(at(asked, 0).webhook_id).toBe("WH-E2E-TUNNEL");
  });

  test("PayPal FAILURE → stored, never forwarded, terminally failed", async ({
    request,
  }) => {
    await setPayPalMode(request, "FAILURE");
    const eventId = `WH-FORGED-${Date.now()}`;
    const res = await request.post(ROUTE, delivery(eventId, `tx-${eventId}`));

    // Acknowledged: a forged delivery is settled, so PayPal must not retry.
    expect(res.status()).toBe(200);
    expect(await sinkDeliveriesFor(request, eventId)).toHaveLength(0);
  });

  test("PayPal unreachable → held, retryable status, nothing forwarded", async ({
    request,
  }) => {
    await setPayPalMode(request, "ERROR");
    const eventId = `WH-OUTAGE-${Date.now()}`;
    const res = await request.post(ROUTE, delivery(eventId, `tx-${eventId}`));

    // NOT a 2xx: a 2xx would tell PayPal the event is handled and it would
    // never send it again, stranding a legitimate event behind an outage.
    expect(res.status()).toBe(503);
    expect(res.headers()["retry-after"]).toBeTruthy();
    const body = (await res.json()) as { verification: string };
    expect(body.verification).toBe("verification-pending");
    expect(await sinkDeliveriesFor(request, eventId)).toHaveLength(0);
  });

  test("a PayPal that never answers is acknowledged inside PayPal's window", async ({
    request,
  }) => {
    // The case the ack budget exists for. Verification used to run with the
    // shared client's defaults — 15s per attempt, three attempts, plus
    // backoff, roughly 55s — against a PayPal that accepts the request and
    // then says nothing. PayPal gives up waiting after about 30 seconds and
    // redelivers, so the slowest possible answer was also the one that
    // guaranteed a duplicate. One attempt, 5 seconds, then the recoverable
    // pending state and a 503 that asks for the redelivery deliberately.
    await setPayPalMode(request, "HANG");
    const eventId = `WH-HANG-${Date.now()}`;
    const started = Date.now();
    const res = await request.post(ROUTE, delivery(eventId, `tx-${eventId}`));
    const elapsedMs = Date.now() - started;

    expect(res.status()).toBe(503);
    expect(res.headers()["retry-after"]).toBeTruthy();
    const body = (await res.json()) as { verification: string };
    expect(body.verification).toBe("verification-pending");
    // Comfortably inside PayPal's ~30s window, and nowhere near the ~55s the
    // unbounded call could take.
    expect(elapsedMs).toBeLessThan(6000);
    expect(await sinkDeliveriesFor(request, eventId)).toHaveLength(0);

    await setPayPalMode(request, "SUCCESS");
  });

  test("an unreadable answer is also 'no answer', not a failure", async ({
    request,
  }) => {
    await setPayPalMode(request, "GARBAGE");
    const eventId = `WH-GARBAGE-${Date.now()}`;
    const res = await request.post(ROUTE, delivery(eventId, `tx-${eventId}`));
    expect(res.status()).toBe(503);
    expect(await sinkDeliveriesFor(request, eventId)).toHaveLength(0);
  });

  test("a token failure is 'no answer' too", async ({ request }) => {
    await setPayPalMode(request, "TOKEN_ERROR");
    const eventId = `WH-TOKEN-${Date.now()}`;
    const res = await request.post(ROUTE, delivery(eventId, `tx-${eventId}`));
    expect(res.status()).toBe(503);
    await setPayPalMode(request, "SUCCESS");
  });

  test("signature-less tunnel garbage is settled, not held", async ({
    request,
  }) => {
    // The plausibility gate: without it, any internet sender could park an
    // unresolvable queue behind 503s during an outage.
    await setPayPalMode(request, "ERROR");
    const eventId = `WH-JUNK-${Date.now()}`;
    const res = await request.post(ROUTE, {
      headers: { host: TUNNEL_HOST, "content-type": "application/json" },
      data: JSON.stringify({ id: eventId, event_type: "JUNK" }),
    });
    expect(res.status()).toBe(200);
    expect(await sinkDeliveriesFor(request, eventId)).toHaveLength(0);
    await setPayPalMode(request, "SUCCESS");
  });

  test("junk signature values PayPal rejects (HTTP 400) are settled, not held", async ({
    request,
  }) => {
    // The other half of the DoS guard: signature headers can be PRESENT but
    // junk, and real PayPal answers 400 for those rather than FAILURE. That
    // refusal is terminal — the identical question draws the identical 400 —
    // so the delivery must settle as unverified, never become held.
    await setPayPalMode(request, "INVALID");
    const eventId = `WH-INVALID-${Date.now()}`;
    const res = await request.post(ROUTE, delivery(eventId, `tx-${eventId}`));

    // Settled with a 2xx: PayPal (or the junk's sender) is not told to retry.
    expect(res.status()).toBe(200);
    expect(await sinkDeliveriesFor(request, eventId)).toHaveLength(0);

    // Proof it was settled rather than held: a held row answers a repeat with
    // 503, a settled one acknowledges it as a duplicate.
    const again = await request.post(ROUTE, delivery(eventId, `tx-${eventId}`));
    expect(again.status()).toBe(200);
    expect(((await again.json()) as { duplicate?: boolean }).duplicate).toBe(
      true,
    );
    expect(await sinkDeliveriesFor(request, eventId)).toHaveLength(0);
    await setPayPalMode(request, "SUCCESS");
  });

  test("a held delivery is forwarded when PayPal later verifies it, and so is every later attempt", async ({
    request,
  }) => {
    // 1. The outage: PayPal cannot be reached, so PayPal Emulator holds the event.
    await setPayPalMode(request, "ERROR");
    const eventId = `WH-RECOVER-${Date.now()}`;
    const first = await request.post(
      ROUTE,
      delivery(eventId, `tx1-${eventId}`),
    );
    expect(first.status()).toBe(503);
    expect(await sinkDeliveriesFor(request, eventId)).toHaveLength(0);

    // 2. PayPal redelivers — a new attempt, with its own transmission id,
    //    because PayPal does not document the id as stable across retries.
    await setPayPalMode(request, "SUCCESS");
    const second = await request.post(
      ROUTE,
      delivery(eventId, `tx2-${eventId}`),
    );
    expect(second.status()).toBe(200);
    const recovered = (await second.json()) as {
      verification: string;
      recovered: boolean;
    };
    expect(recovered.verification).toBe("verified");
    expect(recovered.recovered).toBe(true);

    // The app gets it.
    const delivered = await sinkDeliveriesFor(request, eventId);
    expect(delivered).toHaveLength(1);
    expect(
      at(delivered, 0).headers["x-paypal-emulator-signature-verification"],
    ).toBe("verified");

    // 3. A third attempt (PayPal did not see the 200 in time) reaches the
    //    app as well, exactly as it would with no PayPal Emulator in between, so a
    //    handler's de-duplication is exercised by the real thing.
    const third = await request.post(
      ROUTE,
      delivery(eventId, `tx3-${eventId}`),
    );
    expect(third.status()).toBe(200);
    expect(((await third.json()) as { duplicate?: boolean }).duplicate).toBe(
      true,
    );
    const all = await sinkDeliveriesFor(request, eventId);
    expect(all).toHaveLength(2);
    expect(at(all, 1).headers["paypal-transmission-id"]).toBe(`tx3-${eventId}`);
  });

  test("a held delivery that later FAILS verification stays unforwarded", async ({
    request,
  }) => {
    await setPayPalMode(request, "ERROR");
    const eventId = `WH-HELD-FORGED-${Date.now()}`;
    expect(
      (await request.post(ROUTE, delivery(eventId, `tx1-${eventId}`))).status(),
    ).toBe(503);

    await setPayPalMode(request, "FAILURE");
    const second = await request.post(
      ROUTE,
      delivery(eventId, `tx2-${eventId}`),
    );
    expect(second.status()).toBe(200);
    expect(
      ((await second.json()) as { verification: string }).verification,
    ).toBe("failed");
    expect(await sinkDeliveriesFor(request, eventId)).toHaveLength(0);
    await setPayPalMode(request, "SUCCESS");
  });

  test("a redelivery of a verified delivery is verified for itself and forwarded again", async ({
    request,
  }) => {
    await setPayPalMode(request, "SUCCESS");
    const eventId = `WH-DUP-${Date.now()}`;
    await request.post(ROUTE, delivery(eventId, `tx1-${eventId}`));
    await expectSinkDeliveriesFor(request, eventId).toBe(1);

    const countVerifications = async () =>
      (
        (await (await request.get(`${FAKE_PAYPAL_URL}/_mode`)).json()) as {
          verifications: number;
        }
      ).verifications;
    const before = await countVerifications();

    const again = await request.post(
      ROUTE,
      delivery(eventId, `tx2-${eventId}`),
    );
    expect(again.status()).toBe(200);
    // The attempt's own signature is what the forward vouches for, so it is
    // asked about once; the body alone proves nothing about these headers.
    expect(await countVerifications()).toBe(before + 1);
    const delivered = await sinkDeliveriesFor(request, eventId);
    expect(delivered).toHaveLength(2);
    expect(at(delivered, 1).headers["paypal-transmission-id"]).toBe(
      `tx2-${eventId}`,
    );
  });

  test("a handler that fails is reported to PayPal, and PayPal's redelivery recovers it", async ({
    request,
    page,
  }) => {
    await setPayPalMode(request, "SUCCESS");
    const eventId = `WH-HANDLER-500-${Date.now()}`;
    await scriptHandler(request, eventId, [500]);

    // A 2xx here would tell PayPal the event was handled while the app
    // refused it, and PayPal would never try again.
    const first = await request.post(
      ROUTE,
      delivery(eventId, `tx1-${eventId}`),
    );
    expect(first.status()).toBe(502);
    expect(await sinkDeliveriesFor(request, eventId)).toHaveLength(1);

    const second = await request.post(
      ROUTE,
      delivery(eventId, `tx2-${eventId}`),
    );
    expect(second.status()).toBe(200);
    const delivered = await sinkDeliveriesFor(request, eventId);
    expect(delivered).toHaveLength(2);
    // The exact bytes PayPal signed, both times.
    expect(at(delivered, 1).body).toBe(at(delivered, 0).body);

    // The drawer tells PayPal's redelivery apart from the original, and does
    // not count it as a retry: PayPal Emulator re-sent nothing.
    //
    // The page reads a deep-linked event on the server and renders it with
    // the drawer (#923). It used to fetch it with a Server Action after
    // hydration, and this test waited on that action's answer because
    // reading the rows straight after `goto` gave the round trip the
    // assertion's 5s (#938). There is no round trip left. What remains is
    // the `loading.tsx` reveal, which gotoDashboard waits for on the
    // navigation's budget, so the rows are read on the default 5s.
    const drawerEventId = `tx1-${eventId}`;
    await gotoDashboard(page, `/dashboard/webhooks?event=${drawerEventId}`);
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByTestId("attempt-source")).toHaveText([
      `Delivery, transmission tx1-${eventId}`,
      `Delivery, transmission tx2-${eventId}`,
    ]);
    const retries = dialog
      .getByText("Retries", { exact: true })
      .locator("xpath=following-sibling::p");
    await expect(retries).toHaveText(["0", "retries recorded"]);
  });

  test("a handler that never answers is reported inside PayPal's window", async ({
    request,
  }) => {
    await setPayPalMode(request, "SUCCESS");
    const eventId = `WH-HANDLER-HANG-${Date.now()}`;
    await scriptHandler(request, eventId, ["hang"]);

    const started = Date.now();
    const res = await request.post(ROUTE, delivery(eventId, `tx-${eventId}`));
    const elapsedMs = Date.now() - started;

    expect(res.status()).toBe(502);
    // The 5s forward timeout, far inside PayPal's ~30s.
    expect(elapsedMs).toBeGreaterThanOrEqual(5000);
    expect(elapsedMs).toBeLessThan(15_000);
  });

  test("a different body wearing a held event's id never touches the held row", async ({
    request,
  }) => {
    await setPayPalMode(request, "ERROR");
    const eventId = `WH-IMPOSTER-${Date.now()}`;
    expect(
      (await request.post(ROUTE, delivery(eventId, `tx1-${eventId}`))).status(),
    ).toBe(503);

    // Same event id, different payload, and now PayPal says FAILURE for it.
    await setPayPalMode(request, "FAILURE");
    const imposter = await request.post(ROUTE, {
      headers: delivery(eventId, `tx-imposter-${eventId}`).headers,
      data: JSON.stringify({
        id: eventId,
        event_type: "PAYMENT.CAPTURE.COMPLETED",
        resource: { id: "CAP-SOMETHING-ELSE", amount: { value: "9999.00" } },
      }),
    });
    expect(imposter.status()).toBe(200);
    expect(await sinkDeliveriesFor(request, eventId)).toHaveLength(0);

    // The original is still held, so PayPal's genuine redelivery can still
    // rescue it.
    await setPayPalMode(request, "SUCCESS");
    const genuine = await request.post(
      ROUTE,
      delivery(eventId, `tx2-${eventId}`),
    );
    expect(genuine.status()).toBe(200);
    expect(((await genuine.json()) as { recovered?: boolean }).recovered).toBe(
      true,
    );
  });
});

test.describe("Re-verifying a held delivery from the UI", () => {
  test("asks PayPal again, and forwards once it answers SUCCESS", async ({
    request,
  }) => {
    await setPayPalMode(request, "ERROR");
    const eventId = `WH-REVERIFY-${Date.now()}`;
    const transmissionId = `tx-${eventId}`;
    expect(
      (await request.post(ROUTE, delivery(eventId, transmissionId))).status(),
    ).toBe(503);

    // Retry-forward must NEVER stand in for verification.
    const retry = await request.put(ROUTE, {
      data: { eventId: transmissionId },
    });
    expect(retry.status()).toBe(403);
    expect(((await retry.json()) as { blockReason: string }).blockReason).toBe(
      "verification-pending",
    );
    expect(await sinkDeliveriesFor(request, eventId)).toHaveLength(0);

    // Re-verify while PayPal is still down: still held, still not forwarded.
    const held = await request.fetch(ROUTE, {
      method: "PATCH",
      data: { eventId: transmissionId },
    });
    expect(held.status()).toBe(503);
    expect(await sinkDeliveriesFor(request, eventId)).toHaveLength(0);

    // PayPal comes back; re-verify resolves it and the app finally gets it.
    await setPayPalMode(request, "SUCCESS");
    const ok = await request.fetch(ROUTE, {
      method: "PATCH",
      data: { eventId: transmissionId },
    });
    expect(ok.status()).toBe(200);
    const body = (await ok.json()) as {
      verification: string;
      recovered: boolean;
      forwarded: boolean;
    };
    expect(body).toMatchObject({
      verification: "verified",
      recovered: true,
      forwarded: true,
    });
    expect(await sinkDeliveriesFor(request, eventId)).toHaveLength(1);

    // Re-verifying a settled delivery is refused, not repeated.
    const again = await request.fetch(ROUTE, {
      method: "PATCH",
      data: { eventId: transmissionId },
    });
    expect(again.status()).toBe(409);
    expect(await sinkDeliveriesFor(request, eventId)).toHaveLength(1);
  });

  test("records PayPal's FAILURE verdict and keeps the delivery blocked", async ({
    request,
  }) => {
    await setPayPalMode(request, "ERROR");
    const eventId = `WH-REVERIFY-FAIL-${Date.now()}`;
    const transmissionId = `tx-${eventId}`;
    await request.post(ROUTE, delivery(eventId, transmissionId));

    await setPayPalMode(request, "FAILURE");
    const res = await request.fetch(ROUTE, {
      method: "PATCH",
      data: { eventId: transmissionId },
    });
    expect(res.status()).toBe(200);
    expect((await res.json()) as { verification: string }).toMatchObject({
      verification: "failed",
      blockReason: "signature-failed",
    });
    expect(await sinkDeliveriesFor(request, eventId)).toHaveLength(0);
    await setPayPalMode(request, "SUCCESS");
  });

  test("settles a held delivery when PayPal rejects the question (HTTP 400)", async ({
    request,
  }) => {
    // A held row must always have an exit: if PayPal answers 400 to the
    // re-verification, the same question will draw the same refusal forever,
    // so the row settles as terminally unverified instead of staying stuck.
    await setPayPalMode(request, "ERROR");
    const eventId = `WH-REVERIFY-INVALID-${Date.now()}`;
    const transmissionId = `tx-${eventId}`;
    expect(
      (await request.post(ROUTE, delivery(eventId, transmissionId))).status(),
    ).toBe(503);

    await setPayPalMode(request, "INVALID");
    const res = await request.fetch(ROUTE, {
      method: "PATCH",
      data: { eventId: transmissionId },
    });
    expect(res.status()).toBe(200);
    expect((await res.json()) as { verification: string }).toMatchObject({
      verification: "unverified",
      blocked: true,
      blockReason: "unverified-tunnel",
    });
    expect(await sinkDeliveriesFor(request, eventId)).toHaveLength(0);

    // Settled means settled: no second re-verification, and still nothing
    // reaches the app.
    const again = await request.fetch(ROUTE, {
      method: "PATCH",
      data: { eventId: transmissionId },
    });
    expect(again.status()).toBe(409);
    expect(await sinkDeliveriesFor(request, eventId)).toHaveLength(0);
    await setPayPalMode(request, "SUCCESS");
  });

  test("the management endpoints are closed to the tunnel", async ({
    request,
  }) => {
    for (const method of ["PUT", "PATCH"] as const) {
      const res = await request.fetch(ROUTE, {
        method,
        headers: { host: TUNNEL_HOST },
        data: { eventId: "anything" },
      });
      expect(res.status()).toBe(404);
      expect(await res.text()).toBe("");
    }
  });
});

test.describe("What the Webhooks page shows", () => {
  test("held, verified and failed deliveries each read honestly", async ({
    request,
    page,
  }) => {
    // One of each, so the page is judged on the whole set.
    await setPayPalMode(request, "SUCCESS");
    const okId = `WH-UI-OK-${Date.now()}`;
    await request.post(ROUTE, delivery(okId, `tx-${okId}`));

    await setPayPalMode(request, "FAILURE");
    const failedId = `WH-UI-FAILED-${Date.now()}`;
    await request.post(ROUTE, delivery(failedId, `tx-${failedId}`));

    await setPayPalMode(request, "ERROR");
    const heldId = `WH-UI-HELD-${Date.now()}`;
    await request.post(ROUTE, delivery(heldId, `tx-${heldId}`));
    await setPayPalMode(request, "SUCCESS");

    await page.goto("/dashboard/webhooks");
    // The held delivery is announced, and never called blocked or rejected.
    const banner = page.getByTestId("verification-pending-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("awaiting signature verification");

    // Verified delivery: delivered to the app, applied to PayPal Emulator's data.
    await page.goto(`/dashboard/webhooks?event=tx-${okId}`);
    let dialog = page.getByRole("dialog");
    await expect(dialog.getByText("Verified by PayPal")).toBeVisible();
    await expect(dialog.getByText("DELIVERED").first()).toBeVisible();
    await expect(dialog.getByText("Applied", { exact: true })).toBeVisible();

    // Failed delivery: stored with its reason, not forwarded, not applied.
    await page.goto(`/dashboard/webhooks?event=tx-${failedId}`);
    dialog = page.getByRole("dialog");
    await expect(dialog.getByText("BLOCKED").first()).toBeVisible();
    await expect(dialog.getByTestId("forward-rejection")).toContainText(
      "Not forwarded to your app",
    );
    await expect(dialog.getByText("Not applied")).toBeVisible();

    // Held delivery: the action offered is RE-VERIFY, not retry.
    await page.goto(`/dashboard/webhooks?event=tx-${heldId}`);
    dialog = page.getByRole("dialog");
    await expect(
      dialog.getByText("Verification pending", { exact: true }),
    ).toBeVisible();
    await expect(dialog.getByTestId("reverify-button")).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: /Retry forward/ }),
    ).toHaveCount(0);
    await expect(
      dialog.getByText(/manual retry can never stand in for verification/),
    ).toBeVisible();
  });

  test("keeps PayPal's answer on screen after re-verify settles a held delivery", async ({
    request,
    page,
  }) => {
    // Settling reloads the event as no longer held, which swaps the footer
    // from re-verify to retry; the answer has to survive that swap (#651).
    await setPayPalMode(request, "ERROR");
    const heldId = `WH-UI-SETTLE-${Date.now()}`;
    await request.post(ROUTE, delivery(heldId, `tx-${heldId}`));
    await setPayPalMode(request, "SUCCESS");

    const dialog = await openWebhookEvent(page, `tx-${heldId}`);
    await dialog.getByTestId("reverify-button").click();

    await expect(
      dialog.getByRole("button", { name: /Retry forward/ }),
    ).toBeVisible();
    await expect(dialog.getByTestId("reverify-button")).toHaveCount(0);
    await expect(dialog.getByRole("status")).toHaveText(
      "Verified by PayPal and forwarded to your app.",
    );
    await expectSinkDeliveriesFor(request, heldId).toBe(1);
  });
});

test.describe("Inspecting a delivery PayPal sent", () => {
  test("a delivery naming no order reads as a sandbox journey", async ({
    request,
    page,
  }) => {
    // This server is on the sandbox, and the delivery came in over the
    // tunnel and was verified by PayPal: nothing about it is the emulator.
    // Its payload names a capture and no order, so the delivery is the
    // journey's root, and no recorded call says which mode it arrived in.
    // The store it was read from does (#1395).
    await setPayPalMode(request, "SUCCESS");
    const eventId = `WH-INSPECT-SANDBOX-${Date.now()}`;
    const transmissionId = `tx-${eventId}`;
    const res = await request.post(ROUTE, delivery(eventId, transmissionId));
    expect(res.status()).toBe(200);

    await page.goto(
      `/dashboard/journeys/${encodeURIComponent(transmissionId)}`,
    );
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: `Webhook event ${transmissionId}`,
      }),
    ).toBeVisible();
    // The session line's facts: every one after the first starts with an
    // aria-hidden "·" separator (JourneySessionLine), so the mode reads as
    // that separator and the word, and the word alone matches nothing.
    const main = page.getByRole("main");
    await expect(main.getByText(/^·\s*Sandbox$/)).toBeVisible();
    await expect(main.getByText(/^·\s*Emulator$/)).toHaveCount(0);
  });

  test("a delivery PayPal verified credits PayPal on its card, as its note does", async ({
    request,
    page,
  }) => {
    // The summary and the note sit on one card, so they must name the same
    // party: this delivery was checked by PayPal's verify-webhook-signature,
    // not by PayPal Emulator (#1399).
    await setPayPalMode(request, "SUCCESS");
    const eventId = `WH-INSPECT-CREDIT-${Date.now()}`;
    const transmissionId = `tx-${eventId}`;
    const res = await request.post(ROUTE, delivery(eventId, transmissionId));
    expect(res.status()).toBe(200);

    await page.goto(
      `/dashboard/journeys/${encodeURIComponent(transmissionId)}`,
    );
    const card = page.getByRole("region", {
      name: "Webhook received and verified",
    });
    await expect(
      card.getByText(
        "This delivery is the story, and PayPal verified its signature against the raw body before PayPal Emulator acted on it.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(
      card.getByText("Verified by PayPal", { exact: true }),
    ).toBeVisible();
  });
});

test.describe("Keyboard focus through re-verify", () => {
  // Enter on the footer button must leave focus inside the modal: while
  // PayPal is being asked, and after the answer settles the delivery and the
  // footer swaps from re-verify to retry (#738). A FAILURE verdict swaps to
  // a refused retry, which is the state a native `disabled` would drop focus
  // from, so both verdicts are walked.
  for (const { mode, verdict } of [
    { mode: "SUCCESS", verdict: "verified" },
    { mode: "FAILURE", verdict: "failed" },
  ] as const) {
    test(`keeps focus in the drawer when PayPal's answer is ${verdict}`, async ({
      request,
      page,
    }) => {
      await setPayPalMode(request, "ERROR");
      const heldId = `WH-UI-KEYS-${verdict.toUpperCase()}-${Date.now()}`;
      await request.post(ROUTE, delivery(heldId, `tx-${heldId}`));
      await setPayPalMode(request, mode);

      // The re-verify request is held until the busy state has been read,
      // so the in-flight focus is asserted, not raced.
      let answer = () => {};
      const answered = new Promise<void>((resolve) => {
        answer = resolve;
      });
      await page.route(
        (url) => url.pathname === ROUTE,
        async (route) => {
          if (route.request().method() === "PATCH") await answered;
          await route.fallback();
        },
      );

      const dialog = await openWebhookEvent(page, `tx-${heldId}`);
      const reverify = dialog.getByTestId("reverify-button");
      await reverify.focus();
      await page.keyboard.press("Enter");

      await expect(reverify).toContainText("Asking PayPal");
      await expect(reverify).toBeFocused();
      await expect(reverify).toBeDisabled();
      answer();

      const retry = dialog.getByRole("button", { name: /Retry forward/ });
      await expect(retry).toBeVisible();
      await expect(retry).toBeFocused();
      await page.keyboard.press("Tab");
      expect(
        await page.evaluate(
          () => document.activeElement?.closest('[role="dialog"]') != null,
        ),
      ).toBe(true);
      await setPayPalMode(request, "SUCCESS");
    });
  }
});

test.describe("Poll mode against the same server", () => {
  test("a polled event is stored, PayPal Emulator-signed and forwarded once", async ({
    request,
    page,
  }) => {
    // Poll mode is the tunnel-free relay: PayPal Emulator FETCHES events instead of
    // receiving them, so there is no delivery signature to check. It is the
    // one verification state that arrives without a PayPal verdict, and it
    // still has to reach the app.
    const eventId = `WH-POLLED-${Date.now()}`;
    const queued = await request.post(`${FAKE_PAYPAL_URL}/_events`, {
      data: {
        events: [
          {
            id: eventId,
            event_type: "PAYMENT.CAPTURE.COMPLETED",
            create_time: new Date().toISOString(),
            resource_type: "capture",
            resource: { id: `CAP-${eventId}`, status: "COMPLETED" },
          },
        ],
      },
    });
    expect(queued.ok()).toBe(true);

    await page.goto("/dashboard");
    await page
      .getByRole("button", { name: "Choose webhook relay mode" })
      .click();
    await page
      .getByRole("menu", { name: "Webhook relay mode" })
      .getByRole("menuitem", { name: /Poll PayPal/ })
      .click();

    // The relay forwards on its first pass; assert at the far end.
    await expect
      .poll(async () => (await sinkDeliveriesFor(request, eventId)).length, {
        timeout: 15_000,
      })
      .toBe(1);

    const delivered = await sinkDeliveriesFor(request, eventId);
    expect(
      at(delivered, 0).headers["x-paypal-emulator-signature-verification"],
    ).toBe("polled");
    expect(at(delivered, 0).headers["x-paypal-emulator-source"]).toBe("poll");
    // PayPal Emulator signs its own forward, so a handler verifying through PayPal Emulator's
    // API base still gets a real signature to check.
    expect(at(delivered, 0).headers["paypal-transmission-id"]).toContain(
      "PAYPAL-EMULATOR-POLL-",
    );

    // Stop the relay so it cannot keep polling behind later tests. The
    // control lives in the chip's popover, so open that first.
    await page.getByRole("button", { name: /Polling PayPal|Polling:/ }).click();
    await page.getByRole("button", { name: "Stop polling" }).click();
    await expect(
      page.getByRole("button", { name: /Polling PayPal|Polling:/ }),
    ).toHaveCount(0);

    // ...and the stored event reads honestly in the feed.
    await page.goto(`/dashboard/webhooks?event=${eventId}`);
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("Polled", { exact: true })).toBeVisible();
    await expect(dialog.getByText("DELIVERED").first()).toBeVisible();

    // ...and on its journey card, which credits the fetch rather than a
    // signature check nobody made, as its note does (#1399).
    await page.goto(`/dashboard/journeys/${encodeURIComponent(eventId)}`);
    const card = page.getByRole("region", {
      name: "Webhook received and verified",
    });
    await expect(
      card.getByText(
        "This delivery is the story, and PayPal Emulator fetched it from PayPal over an authenticated connection, so PayPal sent no signature to check.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(
      card.getByText(
        "Fetched by PayPal Emulator over an authenticated connection",
        { exact: true },
      ),
    ).toBeVisible();
  });
});
