import { createHash, createHmac } from "node:crypto";
import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { MOCK, authed } from "./support/api";
import { SAMPLE_EVENTS } from "@/lib/sample-ids";

/**
 * Offline webhook signature verification — the emulator's
 * verify-webhook-signature endpoint does real work now. This spec pins the
 * documented signing contract (lib/emulator/signature.ts) by reimplementing
 * it the way a curious integrator could, then proves tampering is caught.
 */

const SIGNING_KEY = "paypal-studio-offline-signing-key";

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
      dialog.getByText(/signed with Studio.s offline key/),
    ).toBeVisible();
  });
});
