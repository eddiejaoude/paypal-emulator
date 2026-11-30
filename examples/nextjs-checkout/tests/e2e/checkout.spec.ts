import { connect } from "@paypal-emulator/test";
import { expect, test, type Page } from "@playwright/test";

/**
 * The PayPal Emulator playwright.config.ts started for this run, through the
 * test helper, so a spec can ask it what it did.
 */
function paypalEmulator() {
  const url: unknown = test.info().config.metadata.paypalEmulatorUrl;
  if (typeof url !== "string") {
    throw new Error(
      "playwright.config.ts names no PayPal Emulator: set metadata.paypalEmulatorUrl.",
    );
  }
  return connect(url);
}

/**
 * Press one of the buttons on PayPal Emulator's approval page until `effect`
 * holds. The page is a Next.js page, and a press that lands before it has
 * hydrated reaches no handler, so a single click can do nothing.
 */
async function pressUntil(
  page: Page,
  name: string,
  effect: () => Promise<void>,
): Promise<void> {
  const button = page.getByRole("button", { name });
  await expect(button).toBeVisible();
  await expect(async () => {
    if (await button.isVisible()) await button.click();
    await effect();
  }).toPass({ timeout: 10_000 });
}

/** PayPal Emulator's own buyer approval page for this order. */
async function expectApprovalPage(page: Page): Promise<void> {
  await expect(
    page.getByRole("heading", { name: "Pay merchant@business.example.com" }),
  ).toBeVisible();
  await expect(page.getByText("$48.00")).toBeVisible();
}

test("completes an approved checkout against PayPal Emulator, and its handler accepts the signed capture webhook", async ({
  page,
}) => {
  const since = new Date();
  await page.goto("/");
  await expect(
    page.getByText("Active target: PayPal Emulator recording proxy"),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "A separate app, connected locally" }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Open API Requests in PayPal Emulator" }),
  ).toBeVisible();

  await page.getByRole("button", { name: "Continue to PayPal" }).click();

  await expectApprovalPage(page);
  const completeOrder = page.getByRole("heading", {
    name: "Complete your order",
  });
  await pressUntil(page, "Approve payment", async () => {
    await expect(completeOrder).toBeVisible({ timeout: 2_000 });
  });
  const orderId = new URL(page.url()).searchParams.get("token");
  if (!orderId) {
    throw new Error("The storefront's return URL carried no order id.");
  }
  await page.getByRole("button", { name: "Capture payment" }).click();

  await expect(
    page.getByRole("heading", { name: "Your morning ritual is on its way" }),
  ).toBeVisible();
  await expect(page.getByText("$48.00")).toBeVisible();

  // PayPal Emulator delivered the capture's webhook to the storefront's
  // handler, which verified the signature and answered 204.
  const delivery = await paypalEmulator().waitForWebhook({
    type: "PAYMENT.CAPTURE.COMPLETED",
    resourceId: orderId,
    since,
  });
  expect(delivery.attempts.map((attempt) => attempt.status)).toEqual([204]);
});

test("switches to PayPal sandbox by keyboard and refuses to run unconfigured", async ({
  page,
}) => {
  await page.goto("/");

  // Submitting the active target would change nothing, so the button starts
  // disabled and is not a Tab stop.
  const switchTarget = page.getByRole("button", { name: "Switch target" });
  await expect(switchTarget).toBeDisabled();

  // Keyboard only: the radio group takes arrow keys, the submit button is the
  // next stop once the selection differs, and Enter applies the choice.
  await page
    .getByRole("radio", { name: "PayPal Emulator recording proxy" })
    .focus();
  await page.keyboard.press("ArrowDown");
  await expect(
    page.getByRole("radio", { name: "PayPal sandbox" }),
  ).toBeChecked();
  await expect(switchTarget).toBeEnabled();
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("button", { name: "Switch target" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");

  await expect(page.getByText("Active target: PayPal sandbox")).toBeVisible();
  await expect(
    page.getByRole("radio", { name: "PayPal sandbox" }),
  ).toBeChecked();
  // Applied, so there is nothing left to apply.
  await expect(switchTarget).toBeDisabled();

  // The page explains the target it is actually using, not PayPal Emulator always.
  await expect(
    page.getByRole("heading", { name: "The same app, against real sandbox" }),
  ).toBeVisible();
  await expect(
    page.getByText("PayPal hosts the buyer approval page"),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Open the PayPal developer dashboard" }),
  ).toBeVisible();

  // The demo holds no sandbox credentials here, so the run stops at the first
  // outbound call and names the variables to set.
  await page.getByRole("button", { name: "Continue to PayPal" }).click();
  await expect(
    // Next renders its own empty route announcer with the same role.
    page.getByRole("alert").filter({ hasText: "PayPal sandbox needs" }),
  ).toContainText(
    "Set PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET in .env.local",
  );
  await expect(page).toHaveURL("/");

  // Back to PayPal Emulator, and the same browser completes a checkout again.
  await page
    .getByRole("radio", { name: "PayPal Emulator recording proxy" })
    .check();
  await page.getByRole("button", { name: "Switch target" }).click();
  await expect(
    page.getByText("Active target: PayPal Emulator recording proxy"),
  ).toBeVisible();

  await page.getByRole("button", { name: "Continue to PayPal" }).click();
  await expectApprovalPage(page);
});

test("returns a cancelled checkout without capture", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Continue to PayPal" }).click();
  await expectApprovalPage(page);
  const noPayment = page.getByRole("heading", {
    name: "No payment was captured",
  });
  await pressUntil(page, "Cancel and return", async () => {
    await expect(noPayment).toBeVisible({ timeout: 2_000 });
  });

  // The target is an app setting, not storefront furniture: the control and
  // the active target stay on every page of the demo.
  await expect(
    page.getByText("Active target: PayPal Emulator recording proxy"),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Switch target" }),
  ).toBeVisible();
});
