import { test, expect } from "./support/coverage-fixture";
import { SAMPLE_CAPTURES, SAMPLE_EVENTS } from "@/lib/sample-ids";

test.describe("Webhooks page", () => {
  test("shows seeded events and endpoints", async ({ page }) => {
    await page.goto("/dashboard/webhooks");
    await expect(
      page.getByText("PAYMENT.CAPTURE.COMPLETED").first(),
    ).toBeVisible();
    await expect(
      page.getByText("https://yourapp.com/api/webhooks/paypal").first(),
    ).toBeVisible();
  });

  test("registers endpoints from one CTA, and keeps every feed row on one line", async ({
    page,
  }) => {
    // #103: the page used to offer two CTAs for the same intent — an "Add
    // endpoint ↗" anchor in the header and the "New endpoint" inline form —
    // while the handler-coverage rail squeezed the feed into two thirds of
    // the width, wrapping the Timestamp column over three lines per row.
    await page.goto("/dashboard/webhooks");

    await expect(
      page.getByRole("button", { name: "New endpoint" }),
    ).toHaveCount(1);
    await expect(page.getByRole("link", { name: /Add endpoint/ })).toHaveCount(
      0,
    );

    const feed = page.locator("section", {
      has: page.getByRole("heading", { name: "Event Feed" }),
    });
    const rows = feed.locator("tbody tr");
    await expect(rows.first()).toBeVisible();

    for (const width of [1440, 1280]) {
      await page.setViewportSize({ width, height: 900 });

      // The feed is the page's primary content, so it gets the width of the
      // page rather than sharing it with a 380px coverage rail.
      const mainBox = await page.locator("main").boundingBox();
      const feedBox = await feed.boundingBox();
      expect(feedBox!.width / mainBox!.width).toBeGreaterThan(0.9);

      // One line box per Timestamp cell, one line box tall per Resource ID
      // (a long id is clipped, never wrapped), and a table that fits
      // without scrolling sideways.
      const layout = await rows.evaluateAll((trs) =>
        trs.map((tr) => {
          const cells = tr.querySelectorAll("td");
          const timestamp = document.createRange();
          timestamp.selectNodeContents(cells[4]);
          const resourceId = cells[1].firstElementChild as HTMLElement;
          const style = getComputedStyle(resourceId);
          return {
            height: Math.round(tr.getBoundingClientRect().height),
            timestampLines: timestamp.getClientRects().length,
            // Measured, not counted: the client rects of a clipped range
            // are split at the clip edge, while its box height is not.
            resourceIdHeight: resourceId.getBoundingClientRect().height,
            resourceIdLine: parseFloat(style.lineHeight),
            // The full id stays available on hover once it's clipped.
            titled: resourceId.title === resourceId.textContent!.trim(),
            clipped:
              style.textOverflow === "ellipsis" &&
              style.whiteSpace === "nowrap",
          };
        }),
      );
      expect(layout.length).toBeGreaterThan(0);
      for (const row of layout) {
        expect(row.timestampLines, `timestamp at ${width}`).toBe(1);
        expect(row.resourceIdHeight, `resource id at ${width}`).toBeLessThan(
          row.resourceIdLine * 2,
        );
        expect(row.titled).toBe(true);
        expect(row.clipped).toBe(true);
      }
      // Every row is the same height: none of them wrapped.
      expect(new Set(layout.map((r) => r.height)).size).toBe(1);

      const overflow = await feed.locator("table").evaluate((table) => {
        const scroller = table.parentElement!;
        return scroller.scrollWidth - scroller.clientWidth;
      });
      expect(overflow, `sideways scroll at ${width}`).toBe(0);
    }
  });

  test("the event feed reports acceptance honestly with no forward target", async ({
    page,
  }) => {
    // Seeded samples arrive pre-marked "delivered", which is what used to
    // put a 92% delivery rate next to a coverage panel reporting that nothing
    // had ever been delivered. With no STUDIO_FORWARD_URL nothing real has
    // been offered to a handler, so there is no percentage to show.
    await page.goto("/dashboard/webhooks");
    const feed = page.locator("section", {
      has: page.getByRole("heading", { name: "Event Feed" }),
    });
    await expect(feed.getByText("No real deliveries yet")).toBeVisible();
    await expect(feed.getByText(/% handler acceptance/)).toHaveCount(0);
    await expect(feed.getByText(/% delivery rate/)).toHaveCount(0);
  });

  test("clicking an event opens the payload drawer; Escape closes it", async ({
    page,
  }) => {
    // Earlier specs push newer events into the feed, so don't depend on any
    // particular event being on page 1 — the first row works for the
    // open/close mechanics.
    await page.goto("/dashboard/webhooks");
    // #102: the feed row is a focusable row with an accessible name, not a
    // <tr role="button">.
    await page
      .getByRole("row", { name: /Inspect / })
      .first()
      .click();

    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText("Delivery attempts", { exact: false }),
    ).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
  });

  test("?event= deep link opens the drawer with its payload", async ({
    page,
  }) => {
    await page.goto(
      `/dashboard/webhooks?event=${SAMPLE_EVENTS.captureCompleted}`,
    );
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(SAMPLE_EVENTS.captureCompleted);
    // Payload is fetched on demand and rendered as JSON
    await expect(dialog).toContainText(SAMPLE_CAPTURES.chenCaptured);
  });

  test("endpoint delete asks for confirmation and can be cancelled", async ({
    page,
  }) => {
    await page.goto("/dashboard/webhooks");
    await page
      .getByRole("button", {
        name: /Delete webhook endpoint https:\/\/yourapp\.com\/api\/webhooks\/paypal-refunds/,
      })
      .click();

    await expect(
      page.getByText(/Delete this endpoint from your PayPal app\?/),
    ).toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(
      page.getByText(/Delete this endpoint from your PayPal app\?/),
    ).not.toBeVisible();
    // Endpoint still present after cancelling
    await expect(
      page.getByText("https://yourapp.com/api/webhooks/paypal-refunds"),
    ).toBeVisible();
  });
});
