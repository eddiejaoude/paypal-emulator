import { expect, test } from "@playwright/test";

test("completes an approved checkout against PayPal Emulator", async ({
  page,
}) => {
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

  await expect(
    page.getByRole("heading", { name: "Approve test payment" }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Approve payment" }).click();

  await expect(
    page.getByRole("heading", { name: "Complete your order" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Capture payment" }).click();

  await expect(
    page.getByRole("heading", { name: "Your morning ritual is on its way" }),
  ).toBeVisible();
  await expect(page.getByText("$48.00")).toBeVisible();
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
  await expect(
    page.getByRole("heading", { name: "Approve test payment" }),
  ).toBeVisible();
});

test("returns a cancelled checkout without capture", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Continue to PayPal" }).click();
  await page.getByRole("link", { name: "Cancel checkout" }).click();

  await expect(
    page.getByRole("heading", { name: "No payment was captured" }),
  ).toBeVisible();
  // The target is an app setting, not storefront furniture: the control and
  // the active target stay on every page of the demo.
  await expect(
    page.getByText("Active target: PayPal Emulator recording proxy"),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Switch target" }),
  ).toBeVisible();
});
