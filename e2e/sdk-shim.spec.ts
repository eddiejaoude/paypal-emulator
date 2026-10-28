import type { Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { MOCK, authed } from "./support/api";
import { samplePageUrl, serveV6Sample } from "./support/v6-sample";

/**
 * PayPal's own v6 web SDK sample pages, with only their `<script src>`
 * swapped for PayPal Emulator's shim, completing offline (#620). The pages and the
 * stand-in for the sample's server are described in e2e/support/v6-sample.ts.
 *
 * Each flow is the sample's code end to end: its button click calls its own
 * create route, the shim opens PayPal Emulator's approve page as the checkout popup,
 * the buyer chooses there, and the sample's own onApprove or onCancel runs.
 * What lands is then read back from the emulator, so a callback that fired
 * without the resource moving would fail.
 *
 * @route /api/sdk-shim/v6/[revision]/core
 * @route /api/sdk-shim/v6/[revision]/approval
 * @action approveOrderAction
 */

const SHIM_PATH = "/api/sdk-shim/v6/1/core";

/**
 * Press a choice on the approve page in the popup and wait for the popup to
 * close itself. Re-presses if the first click landed before React hydrated,
 * the way e2e/approval-page.spec.ts does; a click that races the close is
 * fine, because the close is the effect.
 */
async function chooseInPopup(popup: Page, name: string): Promise<void> {
  const button = popup.getByRole("button", { name });
  await expect(button).toBeVisible();
  await expect(async () => {
    if (popup.isClosed()) return;
    await button.click();
    await expect.poll(() => popup.isClosed(), { timeout: 2_000 }).toBe(true);
  }).toPass({ timeout: 10_000 });
}

/** Click the sample's PayPal button and return the checkout popup it opens, once it shows `token`'s approve page. */
async function openCheckout(page: Page, buttonName: RegExp): Promise<Page> {
  const opened = page.waitForEvent("popup");
  await page.getByRole("button", { name: buttonName }).click();
  const popup = await opened;
  await popup.waitForURL(/\/approve\?token=/);
  const url = new URL(popup.url());
  expect(url.searchParams.get("paypal_emulator_sdk_shim")).toBe("v6/1");
  expect(url.searchParams.get("paypal_emulator_opener_origin")).toBe(
    "http://localhost:8080",
  );
  return popup;
}

/** The id the sample's alert prints inside its `JSON.stringify(data)`. */
async function idInAlert(page: Page, field: string): Promise<string> {
  const text = await page.locator("alert-component").innerText();
  const match = new RegExp(`"${field}":"([^"]+)"`).exec(text);
  expect(match, `${field} in "${text}"`).not.toBeNull();
  return match?.[1] ?? "";
}

test.describe("PayPal's v6 sample on PayPal Emulator's SDK shim", () => {
  test.beforeEach(async ({ context, request, baseURL }) => {
    await serveV6Sample(context, request, `${baseURL}${SHIM_PATH}`);
  });

  test("one-time payment: create, approve in the popup, capture", async ({
    page,
    request,
  }) => {
    await page.goto(samplePageUrl("oneTimePayment"));
    const button = page.getByRole("button", { name: /Pay with PayPal/ });
    await expect(button).toBeVisible();
    // Pay Later and Credit are PayPal's decisions about a real buyer, so the
    // shim reports them ineligible and the sample leaves their buttons hidden.
    await expect(page.locator("#paylater-button")).toBeHidden();
    await expect(page.locator("#paypal-credit-button")).toBeHidden();

    const popup = await openCheckout(page, /Pay with PayPal/);
    await expect(popup.getByText("$205.00")).toBeVisible();
    await chooseInPopup(popup, "Approve payment");

    await expect(page.locator("alert-component")).toContainText(
      "Order successfully captured!",
    );
    const orderId = await idInAlert(page, "orderId");
    const order = await request.get(`${MOCK}/v2/checkout/orders/${orderId}`, {
      headers: await authed(request),
    });
    expect(((await order.json()) as { status: string }).status).toBe(
      "COMPLETED",
    );
  });

  test("one-time payment: cancelling in the popup runs onCancel and leaves the order unapproved", async ({
    page,
    request,
  }) => {
    await page.goto(samplePageUrl("oneTimePayment"));
    const popup = await openCheckout(page, /Pay with PayPal/);
    const orderId = new URL(popup.url()).searchParams.get("token") ?? "";
    await chooseInPopup(popup, "Cancel and return");

    await expect(page.locator("alert-component")).toContainText(
      `onCancel() callback called ${orderId}`,
    );
    const order = await request.get(`${MOCK}/v2/checkout/orders/${orderId}`, {
      headers: await authed(request),
    });
    expect(((await order.json()) as { status: string }).status).toBe("CREATED");
  });

  test("subscription: create, approve in the popup, ACTIVE", async ({
    page,
    request,
  }) => {
    await page.goto(samplePageUrl("subscriptions"));
    const popup = await openCheckout(page, /Subscribe with PayPal/);
    await expect(popup.getByText("Sample Monthly Plan")).toBeVisible();
    await chooseInPopup(popup, "Approve subscription");

    await expect(page.locator("alert-component")).toContainText(
      "Subscription successfully approved!",
    );
    const subscriptionId = await idInAlert(page, "subscriptionId");
    const sub = await request.get(
      `${MOCK}/v1/billing/subscriptions/${subscriptionId}`,
      { headers: await authed(request) },
    );
    expect(((await sub.json()) as { status: string }).status).toBe("ACTIVE");
  });

  test("save payment: setup token, approve in the popup, payment token", async ({
    page,
    request,
  }) => {
    await page.goto(samplePageUrl("savePayment"));
    const popup = await openCheckout(page, /PayPal/);
    await expect(
      popup.getByText(
        "Save a payment method with merchant@business.example.com",
      ),
    ).toBeVisible();
    await chooseInPopup(popup, "Save payment method");

    await expect(page.locator("alert-component")).toContainText("Vaulted!");
    const text = await page.locator("alert-component").innerText();
    const vaultId = /paymentTokenId \(vaultId\): (\S+)/.exec(text)?.[1] ?? "";
    const token = await request.get(
      `${MOCK}/v3/vault/payment-tokens/${vaultId}`,
      {
        headers: await authed(request),
      },
    );
    expect(token.status()).toBe(200);
  });

  test("an unimplemented component reports ineligible and its page loads without an error", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    const notices: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "info") notices.push(message.text());
    });

    await page.goto(samplePageUrl("venmo"));
    await expect
      .poll(() => notices.some((n) => n.includes("venmo-payments")))
      .toBe(true);
    await expect(page.locator("#venmo-button")).toBeHidden();
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    expect(errors).toEqual([]);
  });
});
