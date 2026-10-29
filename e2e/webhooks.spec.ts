import { test, expect } from "./support/coverage-fixture";
import { focusByTab } from "./support/focus";
import { expectNoSeriousA11yViolations } from "./support/axe";
import { readFileSync } from "node:fs";
import {
  MOCK_EVENT_ID_PREFIX,
  SAMPLE_CAPTURES,
  SAMPLE_EVENTS,
} from "@/lib/sample-ids";
import {
  SAMPLE_ATTEMPT_EXPLANATION,
  SAMPLE_EXPLANATION,
} from "@/lib/webhook-health";

/**
 * The Webhooks page.
 *
 * @action exportFixtureLibrary
 */

/**
 * Read a store-only zip: walk the local file headers, which is all a stored
 * (method 0) archive needs. Deliberately hand-rolled here too — the point of
 * the test is that the writer produces something a plain reader can open, and
 * a zip library would only prove that library agrees with itself.
 */
function readStoredZip(path: string): Map<string, string> {
  const zip = readFileSync(path);
  const entries = new Map<string, string>();
  let offset = 0;
  while (zip.readUInt32LE(offset) === 0x04034b50) {
    const size = zip.readUInt32LE(offset + 18);
    const nameLength = zip.readUInt16LE(offset + 26);
    const extraLength = zip.readUInt16LE(offset + 28);
    const name = zip
      .subarray(offset + 30, offset + 30 + nameLength)
      .toString("utf8");
    const start = offset + 30 + nameLength + extraLength;
    entries.set(name, zip.subarray(start, start + size).toString("utf8"));
    offset = start + size;
  }
  return entries;
}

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

  test("shows and associates a delivery explanation for keyboard users", async ({
    page,
  }) => {
    await page.goto("/dashboard/webhooks");
    const trigger = page
      .locator("tbody")
      .getByRole("button", { name: /DELIVERED|FAILED|BLOCKED|PENDING/ })
      .first();

    await expect(trigger).toBeVisible();
    await focusByTab(page, trigger);

    const descriptionId = await trigger.getAttribute("aria-describedby");
    expect(descriptionId).toBeTruthy();
    const explanation = page.locator(`[id=${JSON.stringify(descriptionId)}]`);
    await expect(explanation).toBeVisible();
    await expect(explanation).not.toBeEmpty();
    await expect(trigger).toBeFocused();
    await expect(trigger).not.toHaveAttribute("title", /.+/);

    await page.keyboard.press("Escape");
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(explanation).toHaveClass("sr-only");
    await expect(trigger).toBeFocused();
  });

  test("marks seeded samples by word, on the feed and the Overview, and leaves a Test Lab delivery unmarked (#1018)", async ({
    page,
  }) => {
    // A real delivery the developer triggered: WH-MOCK-*, which counts.
    await page.goto("/dashboard/sandbox?tab=webhooks");
    await page
      .getByLabel("Event type")
      .selectOption("PAYMENT.CAPTURE.COMPLETED");
    await page.getByRole("button", { name: "Send mock event" }).click();
    await expect(
      page
        .getByRole("region", { name: "Response" })
        .getByText("Webhook Simulator", { exact: true }),
    ).toBeVisible();

    // The simulated delivery is the newest row, so it is on the first page.
    await page.goto("/dashboard/webhooks");
    const simulated = page.getByRole("row", { name: /event WH-MOCK-/ }).first();
    await expect(simulated).toBeVisible();
    await expect(
      simulated.getByRole("button", { name: "sample", exact: true }),
    ).toHaveCount(0);

    // The seed is days old, so on this shared server it sits on a later
    // page: walk forward until its row is listed.
    const seeded = page.getByRole("row", {
      name: new RegExp(`event ${SAMPLE_EVENTS.captureCompleted}$`),
    });
    for (let p = 2; (await seeded.count()) === 0 && p <= 100; p += 1) {
      await page.goto(`/dashboard/webhooks?page=${p}`);
      await expect(page.locator("tbody tr").first()).toBeVisible();
    }
    await expect(seeded).toBeVisible();

    // The marker is a word in its own button, so the status keeps its name.
    const marker = seeded.getByRole("button", { name: "sample", exact: true });
    await expect(marker).toBeVisible();

    // Keyboard only: Tab to the seeded row's status, and its explanation
    // says the attempt is a fixture instead of claiming a 2xx.
    const status = seeded.getByRole("button", {
      name: "DELIVERED",
      exact: true,
    });
    await focusByTab(page, status);
    const describedBy = await status.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const explanation = page.locator(`[id=${JSON.stringify(describedBy)}]`);
    await expect(explanation).toBeVisible();
    await expect(explanation).toHaveText(SAMPLE_ATTEMPT_EXPLANATION);
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/webhooks with a seeded sample's status explanation open",
    );
    await page.keyboard.press("Escape");

    await focusByTab(page, marker);
    const markerId = await marker.getAttribute("aria-describedby");
    await expect(page.locator(`[id=${JSON.stringify(markerId)}]`)).toHaveText(
      SAMPLE_EXPLANATION,
    );

    // The Overview lists the five newest deliveries, which on this shared
    // server may hold no seeded row (tests/component/webhook-sample-marker
    // covers the chip itself): whatever it lists, a seeded row carries the
    // word and its sentence, and the simulated delivery does not.
    await page.goto("/dashboard");
    const overview = page.locator(
      '[data-testid="overview-panel"][data-label="Webhook Events"]',
    );
    const simulatedLink = overview.locator('a[href*="event=WH-MOCK-"]').first();
    await expect(simulatedLink).toBeVisible();
    await expect(simulatedLink).not.toContainText("Seeded sample");
    for (const link of await overview
      .locator(`a[href*="event=${MOCK_EVENT_ID_PREFIX}"]`)
      .all()) {
      await expect(link).toContainText(`sample ${SAMPLE_ATTEMPT_EXPLANATION}`);
    }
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
          // Runs in the page, so no helper import is available here: the
          // cells are read with an explicit check instead.
          const cells = tr.querySelectorAll("td");
          const timestampCell = cells[4];
          const resourceId = cells[1]?.firstElementChild as HTMLElement;
          if (!timestampCell || !resourceId) {
            throw new Error("a feed row is missing its cells");
          }
          const timestamp = document.createRange();
          timestamp.selectNodeContents(timestampCell);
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
    // had ever been delivered. With no PAYPAL_EMULATOR_FORWARD_URL nothing real has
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

  test("the seeded failing delivery shows the handler's answer, not an error line (#1220)", async ({
    page,
  }) => {
    await page.goto(`/dashboard/webhooks?event=${SAMPLE_EVENTS.captureDenied}`);
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("HTTP 500")).toBeVisible();

    const toggle = dialog.getByRole("button", {
      name: "Response (application/json, 33 bytes shown)",
    });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    // Keyboard first: the disclosure opens on Enter and keeps focus.
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(toggle).toBeFocused();

    const answer = dialog.getByTestId("attempt-response");
    await expect(
      answer.getByRole("group", { name: "Response headers" }),
    ).toHaveText("content-type: application/json");
    await expect(
      answer.getByRole("group", { name: "Response body" }),
    ).toContainText('"error": "Internal Server Error"');
    // The words appear only inside the handler's JSON (quoted, as a string
    // token), never as the bare error line a 500 cannot produce.
    await expect(
      dialog.getByText("Internal Server Error", { exact: true }),
    ).toHaveCount(0);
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

test.describe("Fixture library export", () => {
  test("downloads a zip of every tracked event type with an index helper", async ({
    page,
  }) => {
    await page.goto("/dashboard/webhooks");

    const downloading = page.waitForEvent("download");
    await page.getByRole("button", { name: "Export fixture library" }).click();
    const download = await downloading;

    expect(download.suggestedFilename()).toMatch(
      /^paypal-emulator-fixtures-[\d-]+T[\d-]+Z\.zip$/,
    );
    await expect(page.getByText(/\d+ event types exported/)).toBeVisible();

    const entries = readStoredZip(await download.path());
    const index = entries.get("fixtures/index.ts");
    expect(entries.has("fixtures/README.md")).toBe(true);
    expect(index).toBeDefined();

    const payloads = [...entries.keys()].filter((name) =>
      name.endsWith(".json"),
    );
    // The catalogue is server-only, so the exhaustive "one fixture per
    // TRACKED event type" check lives in tests/unit/fixture-library.test.ts,
    // which asserts against TRACKED_EVENTS itself. Here: the archive really
    // carries the whole catalogue (every family of it), the helper indexes
    // every file, and each payload is a delivery a handler could receive.
    expect(payloads.length).toBeGreaterThanOrEqual(30);
    for (const name of payloads) {
      expect(index).toContain(`from "./${name.replace("fixtures/", "")}"`);
      const fixture = JSON.parse(entries.get(name)!) as {
        type: string;
        headers: Record<string, string>;
        event: { event_type: string; resource: Record<string, unknown> };
      };
      expect(fixture.event.event_type, name).toBe(fixture.type);
      expect(fixture.headers["paypal-transmission-sig"], name).toBeTruthy();
      expect(fixture.headers["paypal-auth-algo"], name).toBe("SHA256withRSA");
      expect(Object.keys(fixture.event.resource).length, name).toBeGreaterThan(
        0,
      );
    }

    const types = payloads.map(
      (name) => JSON.parse(entries.get(name)!).type as string,
    );
    for (const expected of [
      "PAYMENT.CAPTURE.COMPLETED",
      "PAYMENT.CAPTURE.REFUNDED",
      "CHECKOUT.ORDER.APPROVED",
      "BILLING.SUBSCRIPTION.ACTIVATED",
      "PAYMENT.SALE.COMPLETED",
      "PAYMENT.AUTHORIZATION.CREATED",
      "CUSTOMER.DISPUTE.CREATED",
      "INVOICING.INVOICE.PAID",
      "PAYMENT.PAYOUTSBATCH.SUCCESS",
      "PAYMENT.PAYOUTS-ITEM.SUCCEEDED",
    ]) {
      expect(types).toContain(expected);
    }

    // Nothing credential-shaped travels in the archive.
    const all = [...entries.values()].join("\n");
    expect(all).not.toMatch(/A21AA/);
    expect(all).not.toMatch(/authorization"\s*:\s*"(?:Bearer|Basic)/i);
  });
});
