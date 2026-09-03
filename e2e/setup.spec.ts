import type { Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";

/**
 * Setup wizard — the credential step is the wizard's only gate, and the last
 * step's banner is the only thing that tells a developer they are done.
 *
 * This server runs offline with no credentials (PAYPAL_CLIENT_ID=""), so the
 * probe's "not detected" branch is the real one here. The mismatch branch
 * needs a server that actually has a different id: setup-probe-mismatch.spec.ts
 * runs against the credentialed server for that.
 */

/** Walk to the credential step — steps 1 and 2 are read-only instructions. */
async function gotoCredentialStep(page: Page) {
  await page.goto("/setup");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByLabel("Client ID")).toBeVisible();
}

test.describe("Setup wizard credential step", () => {
  test("a single character cannot proceed, and the field says why", async ({
    page,
  }) => {
    await gotoCredentialStep(page);
    const continueButton = page.getByRole("button", { name: "Continue" });

    // Untouched: gated, but not yet scolded
    await expect(continueButton).toBeDisabled();
    await expect(page.getByText(/around 80 characters/)).toHaveCount(0);

    await page.getByLabel("Client ID").fill("x");
    await page.getByLabel("Client Secret").fill("y");

    await expect(continueButton).toBeDisabled();
    await expect(
      page.getByText(
        "That looks too short — a PayPal Client ID is around 80 characters.",
      ),
    ).toBeVisible();
    await expect(
      page.getByText(
        "That looks too short — a PayPal Client Secret is around 80 characters.",
      ),
    ).toBeVisible();

    // The hint is wired to the field it belongs to, not just floating near it
    await expect(page.getByLabel("Client ID")).toHaveAttribute(
      "aria-invalid",
      "true",
    );
  });

  test("a value broken by whitespace cannot proceed", async ({ page }) => {
    await gotoCredentialStep(page);

    await page
      .getByLabel("Client ID")
      .fill(`${"A".repeat(20)} ${"B".repeat(20)}`);
    await page.getByLabel("Client Secret").fill("C".repeat(25));

    await expect(page.getByRole("button", { name: "Continue" })).toBeDisabled();
    await expect(page.getByText(/contains a space/)).toBeVisible();
  });

  test("25-character values proceed and reach the .env snippet", async ({
    page,
  }) => {
    await gotoCredentialStep(page);
    const id = "A".repeat(25);
    const secret = "B".repeat(25);

    await page.getByLabel("Client ID").fill(id);
    await page.getByLabel("Client Secret").fill(secret);

    // Well short of PayPal's current ~80, and deliberately still accepted:
    // the gate is a shape check, not a length specification.
    await expect(page.getByText(/around 80 characters/)).toHaveCount(0);
    const continueButton = page.getByRole("button", { name: "Continue" });
    await expect(continueButton).toBeEnabled();
    await continueButton.click();

    await expect(page.getByText("Add to your .env file")).toBeVisible();
    const snippet = page
      .locator("pre")
      .filter({ hasText: "PAYPAL_CLIENT_ID=" });
    await expect(snippet).toContainText(`PAYPAL_CLIENT_ID=${id}`);
    await expect(snippet).toContainText(`PAYPAL_CLIENT_SECRET=${secret}`);
  });

  test("the credential inputs show a visible focus ring", async ({ page }) => {
    await gotoCredentialStep(page);

    for (const label of ["Client ID", "Client Secret"]) {
      const field = page.getByLabel(label);
      await field.focus();
      const ring = await field.evaluate((el) => {
        const style = getComputedStyle(el);
        return {
          style: style.outlineStyle,
          width: parseFloat(style.outlineWidth),
          color: style.outlineColor,
        };
      });
      // The old `focus:outline-none focus:border-zinc-600` left this at
      // none / 0px, with only a 2.29:1 border change to see it by.
      expect(ring.style).not.toBe("none");
      expect(ring.width).toBeGreaterThanOrEqual(2);
      expect(ring.color).not.toBe("rgba(0, 0, 0, 0)");
    }
  });

  test("the probe refuses to claim success with no credentials on the server", async ({
    page,
  }) => {
    await gotoCredentialStep(page);
    await page.getByLabel("Client ID").fill("A".repeat(25));
    await page.getByLabel("Client Secret").fill("B".repeat(25));
    await page.getByRole("button", { name: "Continue" }).click();

    await expect(page.getByText(/Not detected yet/)).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByText(/Credentials detected/)).toHaveCount(0);
    await expect(page.getByText(/don't match what you entered/)).toHaveCount(0);
  });
});
