import type { Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { at } from "@/tests/support/at";
import { waitForSoftNavigation } from "./support/navigation";

/**
 * Journeys — one-click stories. Each run must produce the step log AND the
 * matching state across Orders, Subscriptions, Disputes, and the feed — and,
 * since #444, the recorded calls on API Requests: a journey drives its steps
 * through PayPal Emulator's own recording proxy, so a Test Lab run is evidence in the
 * same place an application's traffic is.
 *
 * @action runJourneyAction
 */

/** Open the URL-backed Scenarios task before touching a journey card. */
async function gotoScenarios(page: Page): Promise<void> {
  await page.goto("/dashboard/sandbox?tab=scenarios");
  await expect(
    page.getByRole("tab", { name: "Scenarios", selected: true }),
  ).toBeVisible();
}

async function runJourney(page: Page, journeyId: string): Promise<void> {
  const card = page.locator(`[data-journey="${journeyId}"]`);
  // Each Run button is named after its journey, and the name follows the
  // label to "Running journey:" while a run is in flight, so this matches
  // both — hence isEnabled, not isVisible, as the guard against clicking a
  // run that is already in flight.
  const runButton = card.getByRole("button", { name: /^Run(ning)? journey:/ });
  await expect(runButton).toBeVisible();
  await expect(async () => {
    if (await runButton.isEnabled()) await runButton.click();
    await expect(card.getByText("Done. See Orders")).toBeVisible({
      timeout: 5_000,
    });
  }).toPass({ timeout: 15_000 });
}

test.describe("Journeys", () => {
  test("cards list their story beats before any run", async ({ page }) => {
    await gotoScenarios(page);
    await expect(page.getByText("A subscriber's first quarter")).toBeVisible();
    await expect(page.getByText("Chargeback: buyer wins")).toBeVisible();
    await expect(
      page.getByText("Declines, retries, and recovery"),
    ).toBeVisible();
    // Five buttons all named "Run" are indistinguishable in a screen
    // reader's control list; each names its journey instead.
    await expect(
      page.getByRole("button", { name: "Run journey: Chargeback: buyer wins" }),
    ).toBeVisible();
  });

  test("the subscriber lifecycle journey produces a recovered subscriber", async ({
    page,
  }) => {
    await gotoScenarios(page);
    await runJourney(page, "subscriber-lifecycle");

    // The step log narrates the arc in order
    await expect(
      page.getByText("Payment failed", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Subscriber recovered")).toBeVisible();

    // …and the subscriber ends the story ACTIVE on the Subscriptions page
    await page.goto("/dashboard/subscriptions");
    const row = page
      .locator("tbody tr")
      .filter({ hasText: "journey.subscriber@email.com" })
      .first();
    await expect(row.getByText("ACTIVE", { exact: true })).toBeVisible();
  });

  test("the purchase-refund journey leaves a refunded order", async ({
    page,
  }) => {
    await gotoScenarios(page);
    await runJourney(page, "purchase-refund");

    await page.goto("/dashboard/payments?q=journey.buyer");
    await expect(
      page.getByText("REFUNDED", { exact: true }).first(),
    ).toBeVisible();
  });

  test("a completed run announces itself and links to the feed", async ({
    page,
  }) => {
    await gotoScenarios(page);
    await runJourney(page, "purchase-refund");

    // The step log is on the card; the toast is what reaches a screen reader
    // — and what a journey run produces is a webhook SEQUENCE, so the link is
    // the feed, not one of its five events.
    const announced = page.getByRole("status", { name: "Action updates" });
    await expect(announced).toContainText("Journey complete: Purchase");
    const feed = announced.getByRole("link", {
      name: "View the webhook feed",
    });
    await expect(feed).toHaveAttribute("href", "/dashboard/webhooks");

    await feed.click();
    await waitForSoftNavigation(page, /\/dashboard\/webhooks$/);
    // Scoped to <main>: the header repeats the page title as a breadcrumb.
    await expect(
      page.locator("#main").getByRole("heading", { name: "Webhooks" }),
    ).toBeVisible();
  });

  test("the chargeback journey leaves a buyer-won dispute", async ({
    page,
  }) => {
    await gotoScenarios(page);
    await runJourney(page, "purchase-dispute");

    await page.goto("/dashboard/disputes");
    const row = page
      .locator("tbody tr")
      .filter({ hasText: "journey.buyer@email.com" })
      .first();
    await expect(row.getByText("Buyer won")).toBeVisible();
  });

  test("a finished dispute run lists each resource it created, each with its own Inspect link", async ({
    page,
  }) => {
    await gotoScenarios(page);
    await runJourney(page, "purchase-dispute");

    // The ids this run narrates, read from its own step log so the links
    // below can only be this run's.
    const card = page.locator('[data-journey="purchase-dispute"]');
    const captured = card.locator("p", { hasText: "Order captured" });
    const orderMatch = /ORD-[\w-]+/.exec(await captured.innerText());
    expect(orderMatch).not.toBeNull();
    const orderId = at(orderMatch ?? [], 0);
    const disputeId = (
      await card
        .locator("p", { hasText: "Buyer opened a dispute" })
        .locator("span")
        .last()
        .innerText()
    ).trim();
    expect(disputeId).not.toBe("");

    // One list item per resource, each naming its kind and id beside its
    // link, so two links never run together as "Inspect journeyInspect
    // journey" with nothing saying which opens which (#690).
    const items = card.getByRole("listitem");
    await expect(items).toHaveCount(2);
    const order = items.nth(0);
    const dispute = items.nth(1);
    await expect(order.getByText("Order", { exact: true })).toBeVisible();
    await expect(order.getByText(orderId, { exact: true })).toBeVisible();
    await expect(dispute.getByText("Dispute", { exact: true })).toBeVisible();
    await expect(dispute.getByText(disputeId, { exact: true })).toBeVisible();

    // Each name starts with the visible label (WCAG 2.2 SC 2.5.3 Label in
    // Name) and ends with the id it opens.
    await expect(
      order.getByRole("link", { name: `Inspect journey for ${orderId}` }),
    ).toHaveAttribute("href", `/dashboard/journeys/${orderId}`);
    await expect(
      dispute.getByRole("link", { name: `Inspect journey for ${disputeId}` }),
    ).toHaveAttribute(
      "href",
      `/dashboard/journeys/${encodeURIComponent(disputeId)}`,
    );
  });

  test("a run is recorded on API Requests: its steps cross the proxy boundary", async ({
    page,
  }) => {
    await gotoScenarios(page);
    await runJourney(page, "purchase-refund");

    // The id this run narrates. Attribution is the whole point: "some order
    // was created at some time" is what the page showed before a journey
    // went over HTTP, and it proves nothing about this run.
    const card = page.locator('[data-journey="purchase-refund"]');
    const created = card.locator("p", {
      hasText: "Order created and approved",
    });
    await expect(created).toBeVisible();
    const narrated = /ORD-[\w-]+/.exec(await created.innerText());
    expect(narrated).not.toBeNull();
    const orderId = at(narrated ?? [], 0);

    // The create is filed against the order its answer named, went to the
    // emulator behind the proxy, and is the 201 the step log claims.
    await page.goto(`/dashboard/requests?resource=${orderId}`);
    const createRow = page
      .locator("tbody tr")
      .filter({ hasText: "/v2/checkout/orders" })
      .first();
    await expect(createRow.getByText("201")).toBeVisible();
    await expect(createRow.getByText("emulator")).toBeVisible();

    // …and the buyer-approval leg, which carries the id in its own path, so
    // this row can only have come from this run.
    await page.goto("/dashboard/requests");
    await expect(
      page.locator("tbody tr").filter({ hasText: `/approve?token=${orderId}` }),
    ).toHaveCount(1);
  });

  test("the failure gauntlet ends in a clean capture", async ({ page }) => {
    await gotoScenarios(page);
    await runJourney(page, "failure-recovery");

    await expect(
      page.getByText("Rate-limited 429, retry succeeded"),
    ).toBeVisible();

    // The .09 async denial left a DECLINED order for the journey buyer
    await page.goto("/dashboard/payments?q=journey.buyer");
    await expect(
      page.getByText("DECLINED", { exact: true }).first(),
    ).toBeVisible();
  });
});
