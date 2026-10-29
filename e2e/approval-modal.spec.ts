import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { approvedSubscription, createOrder } from "./support/api";
import { waitForSoftNavigation } from "./support/navigation";
import { SAMPLE_PLAN_NAMES } from "@/lib/sample-ids";

/**
 * The approval overlay: reaching /approve from inside the dashboard is
 * intercepted into a dialog over the current page, while hard navigation
 * still renders the standalone interstitial. Same consent, two framings.
 */

function orderRow(page: Page, orderId: string): Locator {
  return page.locator("tbody tr").filter({ hasText: orderId }).first();
}

const dialog = (page: Page) =>
  page.getByRole("dialog", { name: "Simulated buyer approval" });

/**
 * Open the overlay from a row's Approve → control. A click that lands before
 * hydration falls back to a full-page navigation (no interception), so
 * retry from the table if the dialog didn't appear.
 */
async function openOverlay(
  page: Page,
  orderId: string,
  name: string,
): Promise<void> {
  await expect(async () => {
    if (!page.url().includes("/dashboard/payments")) {
      await page.goto("/dashboard/payments");
    }
    await orderRow(page, orderId)
      .getByRole("button", { name, exact: true })
      .click();
    await expect(dialog(page)).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
}

test.describe("Approval overlay", () => {
  test("Approve → opens the consent as an overlay; Escape returns to the table", async ({
    page,
    request,
  }) => {
    const { id } = await createOrder(request, { amount: "81.00" });

    await page.goto("/dashboard/payments");
    await openOverlay(page, id, "Approve");

    // The consent rendered in the dialog, URL masked to /approve
    await expect(dialog(page).getByText("$81.00")).toBeVisible();
    await waitForSoftNavigation(page, new RegExp(`/approve\\?token=${id}`));

    // …but the Payments page is still there beneath it
    await expect(
      page.getByRole("heading", { name: "Payments", exact: true }),
    ).toBeVisible();

    // Closing is router.back(): a history traversal the router restores from
    // its own cache, so the URL is DOM state here, not a server round trip.
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/dashboard\/payments/);
  });

  test("approving in the overlay updates the row after close", async ({
    page,
    request,
  }) => {
    const { id } = await createOrder(request, { amount: "82.00" });

    await page.goto("/dashboard/payments");
    await openOverlay(page, id, "Approve");

    await expect(async () => {
      await dialog(page)
        .getByRole("button", { name: "Approve payment" })
        .click();
      await expect(dialog(page).getByText("Order approved")).toBeVisible({
        timeout: 2_000,
      });
    }).toPass({ timeout: 10_000 });

    // Closing refreshes the page beneath — the row now shows APPROVED
    await page.getByRole("button", { name: "Close" }).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(
      orderRow(page, id).getByText("APPROVED", { exact: true }),
    ).toBeVisible();
  });

  test("approving a plan change in the overlay updates the row and drops the consumed link", async ({
    page,
    request,
  }) => {
    const id = await approvedSubscription(request, {
      email: "overlay-revise@test.example.com",
    });

    await page.goto("/dashboard/subscriptions");
    const row = page.locator(`tr[id="${id}"]`);
    await row.getByRole("button", { name: "Change plan" }).click();
    await row
      .getByRole("combobox", { name: "Choose a new plan." })
      .selectOption({ label: SAMPLE_PLAN_NAMES.enterpriseAnnual });
    await row.getByRole("button", { name: "Request change" }).click();
    await row.getByRole("link", { name: "Approve change" }).click();

    await expect(dialog(page)).toBeVisible();
    await expect(async () => {
      await dialog(page)
        .getByRole("button", { name: "Approve plan change" })
        .click();
      await expect(dialog(page).getByText("Plan change approved")).toBeVisible({
        timeout: 2_000,
      });
    }).toPass({ timeout: 10_000 });

    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);

    // Server state refreshed: the row shows the NEW plan…
    await expect(
      row.getByText(SAMPLE_PLAN_NAMES.enterpriseAnnual),
    ).toBeVisible();
    // …and the client-held consent link was consumed, not left dangling
    await expect(row.getByRole("link", { name: "Approve change" })).toHaveCount(
      0,
    );
  });

  test("hard navigation still renders the standalone page, not an overlay", async ({
    page,
    request,
  }) => {
    const { id } = await createOrder(request, { amount: "83.00" });

    await page.goto(`/approve?token=${id}`);
    await expect(page.getByText("$83.00")).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(
      page.getByRole("link", { name: "Back to PayPal Emulator" }),
    ).toBeVisible();
  });
});
