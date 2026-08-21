import { createHash, createHmac } from "node:crypto";
import { test, expect } from "@playwright/test";

/**
 * Poll-mode relay: the relay mode dropdown on the tunnel chip, the honest
 * refusal path (the e2e environment has no PayPal credentials, so selecting
 * poll mode must surface a clear error, never a fake success), and the
 * proxy's local verification of Studio-poll-signed deliveries — the piece
 * that lets a handler's verify-webhook-signature call pass for polled
 * events without any dev-only branching.
 * (The relay engine itself is covered by tests/unit/poller.test.ts.)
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

test.describe("Webhook relay mode menu", () => {
  test("the chevron opens a menu offering tunnel and poll modes", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    await expect(
      page.getByRole("button", { name: "Enable tunnel" }),
    ).toBeVisible();

    await page
      .getByRole("button", { name: "Choose webhook relay mode" })
      .click();

    const menu = page.getByRole("menu", { name: "Webhook relay mode" });
    await expect(menu).toBeVisible();
    await expect(
      menu.getByRole("menuitem", { name: /Cloudflare tunnel/ }),
    ).toBeVisible();
    await expect(
      menu.getByRole("menuitem", { name: /Poll PayPal/ }),
    ).toBeVisible();
    // The verification story is stated up front, not discovered in production
    await expect(menu).toContainText("Studio-signed");
  });

  test("selecting poll mode without credentials fails loudly and is dismissible", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    await page
      .getByRole("button", { name: "Choose webhook relay mode" })
      .click();
    await page.getByRole("menuitem", { name: /Poll PayPal/ }).click();

    // Red error chip, not a fake orange "polling" state
    const chip = page.getByRole("button", { name: "Polling error" });
    await expect(chip).toBeVisible();

    chip.click();
    await expect(page.getByText("Poll mode unavailable")).toBeVisible();
    await expect(page.getByText(/PAYPAL_CLIENT_ID/).first()).toBeVisible();

    await page.getByRole("button", { name: "Dismiss" }).click();
    await expect(
      page.getByRole("button", { name: "Enable tunnel" }),
    ).toBeVisible();
  });
});

test.describe("Proxy verification of poll-signed deliveries", () => {
  const event = {
    id: "WH-POLL-VERIFY-1",
    event_type: "PAYMENT.CAPTURE.COMPLETED",
    resource_type: "capture",
    resource: { id: "CAP-POLL1", status: "COMPLETED" },
  };
  const transmissionId = "STUDIO-POLL-WH-POLL-VERIFY-1";
  const transmissionTime = "2026-08-21T12:00:00.000Z";

  test("a handler verifying through the proxy gets SUCCESS — and FAILURE on tampering", async ({
    request,
  }) => {
    const rawBody = JSON.stringify(event);
    const base = {
      auth_algo: "SHA256withRSA",
      webhook_id: "any",
      transmission_id: transmissionId,
      transmission_time: transmissionTime,
      transmission_sig: sign(transmissionId, transmissionTime, rawBody),
    };

    // Untampered: the proxy answers locally, marked as Studio-verified
    const ok = await request.post(
      "/api/paypal/v1/notifications/verify-webhook-signature",
      { data: { ...base, webhook_event: event } },
    );
    expect(ok.status()).toBe(200);
    expect(ok.headers()["x-studio-verified-by"]).toBe("studio-poll-signature");
    expect(
      ((await ok.json()) as { verification_status: string })
        .verification_status,
    ).toBe("SUCCESS");

    // Tampered payload: same signature, altered body — must FAIL
    const tampered = await request.post(
      "/api/paypal/v1/notifications/verify-webhook-signature",
      {
        data: {
          ...base,
          webhook_event: {
            ...event,
            resource: { ...event.resource, id: "CAP-EVIL" },
          },
        },
      },
    );
    expect(
      ((await tampered.json()) as { verification_status: string })
        .verification_status,
    ).toBe("FAILURE");
  });

  test("non-poll verifications pass through without the Studio marker", async ({
    request,
  }) => {
    const res = await request.post(
      "/api/paypal/v1/notifications/verify-webhook-signature",
      {
        data: {
          auth_algo: "SHA256withRSA",
          webhook_id: "any",
          transmission_id: "not-a-poll-id",
          transmission_time: transmissionTime,
          transmission_sig: "whatever",
          webhook_event: event,
        },
      },
    );
    // Routed to the mode's real target (the emulator offline) — Studio's
    // poll-verification branch must not have answered it.
    expect(res.headers()["x-studio-verified-by"]).toBeUndefined();
  });
});
