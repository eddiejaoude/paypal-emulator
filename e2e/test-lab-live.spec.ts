import { test, expect } from "./support/coverage-fixture";

/**
 * The Test Lab against a LIVE-configured Studio with no live-write opt-in (#6).
 *
 * This project's server runs PAYPAL_ENVIRONMENT=live and, deliberately, no
 * credentials — so Studio resolves offline and nothing here can reach
 * production PayPal, while `getEnvironment()` still reads "live". That is
 * exactly the state the page has to handle honestly: it names PayPal Live as
 * the target rather than the emulator it happens to be parked on, disables
 * every control that would write, and says why. STUDIO_ALLOW_LIVE is unset,
 * and no button in the browser can set it.
 */

test.beforeEach(async ({ page }) => {
  await page.goto("/dashboard/sandbox");
});

test.describe("Test Lab on a live-configured Studio", () => {
  test("names PayPal Live as the target, in both places", async ({ page }) => {
    await expect(
      page.getByRole("main").getByRole("heading", { level: 1 }),
    ).toHaveText("Test Lab");

    const target = page.getByTestId("test-lab-target");
    await expect(target).toContainText("Target: PayPal Live");
    // Above the forms, so it is read before anything is pressed.
    await expect(target).toBeInViewport();
    await expect(page.getByTestId("console-target")).toHaveText("PayPal Live");
    // Neither surface hedges: the emulator this credential-less process is
    // parked on is never named as the target. (Scoped to the two target
    // surfaces — the header's own badge and emulator chip legitimately say
    // "Offline" elsewhere on the page.)
    await expect(target).not.toContainText("Offline Emulator");
    await expect(page.getByTestId("console-target")).toHaveCount(1);

    // This server has no credentials, so Studio is parked on the emulator
    // while the environment says live. The card says both, rather than
    // contradicting the dashboard's offline strip above it.
    await expect(target).toContainText("parked on the emulator");
  });

  test("disables every mutation control and states the reason", async ({
    page,
  }) => {
    const controls = [
      "POST /v2/checkout/orders",
      "POST /v2/checkout/orders/{id}/capture",
      "POST /v1/billing/subscriptions",
      "Send mock event",
    ];
    for (const name of controls) {
      const button = page.getByRole("button", { name, exact: true });
      await expect(button).toBeDisabled();
      // The reason travels with the control, not only with the page.
      await expect(button).toHaveAttribute(
        "title",
        /STUDIO_ALLOW_LIVE is not set/,
      );
    }

    // The PayPal-side ping is a POST to PayPal too, so it is locked with the
    // rest. It only renders when an endpoint was found to aim at.
    const ping = page.getByRole("button", {
      name: "Ping endpoint via PayPal →",
    });
    if ((await ping.count()) > 0) await expect(ping).toBeDisabled();

    // Not a single enabled submit control is left in the tester.
    const enabledSubmits = page.locator(
      "main button[type=submit]:not([disabled])",
    );
    await expect(enabledSubmits).toHaveCount(0);

    // And the page says why, in terms of the two variables that decide it.
    const notices = page.getByTestId("live-writes-locked");
    expect(await notices.count()).toBeGreaterThan(0);
    await expect(notices.first()).toContainText("PAYPAL_ENVIRONMENT=live");
    await expect(notices.first()).toContainText("STUDIO_ALLOW_LIVE");
  });

  test("offers neither the emulator's tools nor PayPal's sandbox cards", async ({
    page,
  }) => {
    // Offline-only tools: magic amounts, the idempotency card, the scripted
    // scenarios. None of them describe anything that happens on live.
    await expect(
      page.getByRole("button", { name: /Scripted scenarios/ }),
    ).toHaveCount(0);
    await expect(page.getByText(/Magic Amounts/)).toHaveCount(0);
    await expect(page.getByText(/PayPal-Request-Id/)).toHaveCount(0);

    // PayPal's test cards are declined by production, so they are not offered
    // either — which leaves no Reference row at all, in the page or the rail.
    await expect(page.getByText("Test Card Numbers")).toHaveCount(0);
    await expect(page.getByText("CCREJECT-REFUSED")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Reference/ })).toHaveCount(
      0,
    );
    await expect(
      page
        .getByRole("navigation", { name: "Test Lab sections" })
        .getByRole("link", { name: "Reference" }),
    ).toHaveCount(0);
  });
});
