import { createHash, createHmac } from "node:crypto";
import type { APIRequestContext, Locator } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { focusByTab } from "./support/focus";
import { expectNoSeriousA11yViolations } from "./support/axe";
import {
  expectSameDocumentURL,
  waitForSoftNavigation,
} from "./support/navigation";
import { openWebhookEvent } from "./support/webhook-drawer";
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

const SIGNING_KEY = "paypal-emulator-offline-signing-key";

/**
 * Deliver one signed capture the way PayPal would, so a Health-filtered feed
 * holds a row this spec owns. PayPal Emulator's documented offline scheme,
 * reimplemented the way a user would (as health-history.spec.ts does).
 */
async function deliverSigned(request: APIRequestContext, eventId: string) {
  const rawBody = JSON.stringify({
    id: eventId,
    event_type: "PAYMENT.CAPTURE.COMPLETED",
    resource_type: "capture",
    resource: {
      id: `CAP-${eventId}`,
      status: "COMPLETED",
      amount: { value: "12.61", currency_code: "USD" },
    },
  });
  const time = new Date().toISOString();
  const bodyHash = createHash("sha256").update(rawBody).digest("hex");
  const res = await request.post("/api/webhooks/paypal", {
    headers: {
      "content-type": "application/json",
      "paypal-transmission-id": eventId,
      "paypal-transmission-time": time,
      "paypal-auth-algo": "SHA256withRSA",
      "paypal-transmission-sig": createHmac("sha256", SIGNING_KEY)
        .update(`${eventId}|${time}|${bodyHash}`)
        .digest("hex"),
    },
    data: rawBody,
  });
  expect(res.ok()).toBe(true);
}

/** The delivery id a feed row opens, from its accessible name. */
async function rowEventId(row: Locator): Promise<string> {
  const id = / event (\S+)$/.exec(
    (await row.getAttribute("aria-label")) ?? "",
  )?.[1];
  expect(id, "a feed row names its delivery").toBeTruthy();
  return id ?? "";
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
    // The page read the event on the server with the deep link, so the
    // payload arrives rendered as JSON in the HTML (#923)
    await expect(dialog).toContainText(SAMPLE_CAPTURES.chenCaptured);
  });

  test("the server answers an ?event= deep link with 200 and the open drawer in its HTML (#1366)", async ({
    request,
  }) => {
    // The response itself, because a browser hides a failed server render:
    // page.goto resolves on a 500, and the client then paints the whole page
    // on its own, drawer included, so every assertion made in the page holds.
    const response = await request.get(
      `/dashboard/webhooks?event=${SAMPLE_EVENTS.captureCompleted}`,
    );
    expect(response.status()).toBe(200);
    const html = await response.text();
    // The drawer as the server rendered it: open on the event and not yet
    // hydrated, with the Copy link control whose origin that pass cannot
    // read from `window`.
    const drawer = html.match(
      /<aside\b[^>]*\baria-label="Webhook event [^"]*"[^>]*>/,
    )?.[0];
    expect(drawer).toContain('role="dialog"');
    expect(drawer).toContain(
      'aria-label="Webhook event PAYMENT.CAPTURE.COMPLETED"',
    );
    expect(drawer).toContain('data-hydrated="false"');
    expect(html).toContain('aria-label="Copy link to this event"');
  });

  test("opening a row puts ?event= in the URL; Escape, Close and the backdrop take it out (#1261)", async ({
    page,
  }) => {
    await page.goto("/dashboard/webhooks");
    const row = page.getByRole("row", { name: /^Inspect / }).first();
    const id = await rowEventId(row);
    const dialog = page.getByRole("dialog");

    for (const close of ["Escape", "Close button", "backdrop"] as const) {
      await row.click();
      await expect(dialog, `opened for ${close}`).toContainText(id);
      await expectSameDocumentURL(
        page,
        (url) => url.searchParams.get("event") === id,
      );

      if (close === "Escape") {
        await page.keyboard.press("Escape");
      } else if (close === "Close button") {
        await dialog
          .getByRole("button", { name: "Close event details" })
          .click();
      } else {
        // The backdrop is the page left of the 760px panel.
        await page.mouse.click(40, 360);
      }
      await expect(dialog, `closed by ${close}`).toBeHidden();
      await expectSameDocumentURL(
        page,
        (url) => url.pathname === "/dashboard/webhooks" && url.search === "",
      );
      await expect(row, `focus back on the row after ${close}`).toBeFocused();
    }

    // Closed means closed: nothing in the URL brings the drawer back.
    await page.reload();
    await expect(row).toBeVisible();
    await expect(dialog).toHaveCount(0);
  });

  test("Back closes a drawer opened from the feed, by keyboard, and focus returns to its row (#1261)", async ({
    page,
  }) => {
    await page.goto("/dashboard/webhooks");
    const row = page.getByRole("row", { name: /^Inspect / }).first();
    const id = await rowEventId(row);
    const dialog = page.getByRole("dialog");

    await focusByTab(page, row);
    await page.keyboard.press("Enter");
    await expect(dialog).toContainText(id);
    await expect(
      dialog.getByRole("button", { name: "Close event details" }),
    ).toBeFocused();

    await page.goBack();
    await expect(dialog).toBeHidden();
    await expectSameDocumentURL(
      page,
      (url) => url.pathname === "/dashboard/webhooks" && url.search === "",
    );
    await expect(row).toBeFocused();
  });

  test("a delivery opened from the sidebar's Activity on this page closes by popping its own history entry (#1261)", async ({
    page,
    request,
  }) => {
    // A delivery of this test's own, so it is the newest Activity item.
    const eventId = `WH-E2E-1261-SIDEBAR-${Date.now()}`;
    await deliverSigned(request, eventId);
    await page.goto("/dashboard/customers");
    await page.goto("/dashboard/webhooks");

    // A next/link to ?event= on the page it is already on: a same-document
    // navigation that pushed its own entry, as a feed row does.
    await page
      .getByRole("list", { name: "Recent activity" })
      .getByRole("link", { name: new RegExp(`CAP-${eventId}`) })
      .click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText(eventId);
    await expectSameDocumentURL(
      page,
      (url) => url.searchParams.get("event") === eventId,
    );

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expectSameDocumentURL(
      page,
      (url) => url.pathname === "/dashboard/webhooks" && url.search === "",
    );

    // Closing popped that entry, so one Back is the page before, not a
    // second copy of the feed.
    await page.goBack();
    await waitForSoftNavigation(
      page,
      (url) => url.pathname === "/dashboard/customers",
    );
  });

  test("boundary: a drawer landed on by link closes in place, and Back then leaves the page (#1261)", async ({
    page,
  }) => {
    await page.goto("/dashboard/customers");
    // The drawer arrives in the server HTML, and an Escape pressed before
    // its listener exists is swallowed, so this waits for hydration.
    const dialog = await openWebhookEvent(page, SAMPLE_EVENTS.captureCompleted);
    await expect(dialog).toContainText(SAMPLE_EVENTS.captureCompleted);

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expectSameDocumentURL(
      page,
      (url) => url.pathname === "/dashboard/webhooks" && url.search === "",
    );

    // The landed URL was replaced, not pushed over: one Back is the page
    // before, with no drawer reopening on the way.
    await page.goBack();
    await waitForSoftNavigation(
      page,
      (url) => url.pathname === "/dashboard/customers",
    );
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("boundary: an unknown ?event= still says it could not be loaded, and closing clears it (#1261)", async ({
    page,
  }) => {
    await page.goto("/dashboard/webhooks?event=WH-NEVER-STORED-1261");
    const dialog = page.getByRole("dialog", { name: "Webhook event details" });
    await expect(dialog).toContainText("This event could not be loaded");

    await dialog.getByRole("button", { name: "Close event details" }).click();
    await expect(dialog).toBeHidden();
    await expectSameDocumentURL(
      page,
      (url) => url.pathname === "/dashboard/webhooks" && url.search === "",
    );
  });

  test("boundary: a Health-filtered feed keeps its page and filter through open and close (#1261)", async ({
    page,
    request,
  }) => {
    const eventId = `WH-E2E-1261-${Date.now()}`;
    await deliverSigned(request, eventId);
    const now = Date.now();
    const filter = {
      page: "1",
      health: "forward-policy:allowed",
      from: new Date(now - 60 * 60_000).toISOString(),
      to: new Date(now + 60 * 60_000).toISOString(),
    };
    const keepsFilter = (url: URL) =>
      Object.entries(filter).every(
        ([key, value]) => url.searchParams.get(key) === value,
      );

    await page.goto(
      `/dashboard/webhooks?${new URLSearchParams(filter).toString()}`,
    );
    const row = page.getByRole("row", {
      name: new RegExp(`event ${eventId}$`),
    });
    await row.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText(eventId);
    await expectSameDocumentURL(
      page,
      (url) => keepsFilter(url) && url.searchParams.get("event") === eventId,
    );

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expectSameDocumentURL(
      page,
      (url) => keepsFilter(url) && !url.searchParams.has("event"),
    );
    await expect(row).toBeVisible();
  });

  test("Copy link puts the delivery's absolute ?event= URL on the clipboard, and it opens that delivery (#1261)", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    // Hydrated first: the button is in the server HTML, and a press only
    // copies once React has attached its handler.
    const dialog = await openWebhookEvent(page, SAMPLE_EVENTS.captureCompleted);
    const copy = dialog.getByRole("button", {
      name: "Copy link to this event",
    });
    // Reachable from the keyboard, and it announces what happened.
    await focusByTab(page, copy);
    await page.keyboard.press("Enter");
    await expect(
      dialog.getByRole("button", { name: "Copied", exact: true }),
    ).toBeVisible();

    const clip = await page.evaluate(() => navigator.clipboard.readText());
    expect(clip).toBe(
      new URL(
        `/dashboard/webhooks?event=${SAMPLE_EVENTS.captureCompleted}`,
        page.url(),
      ).href,
    );

    await page.goto("/dashboard/webhooks");
    await page.goto(clip);
    await expect(page.getByRole("dialog")).toContainText(
      SAMPLE_CAPTURES.chenCaptured,
    );
  });

  test("the seeded failing delivery shows the handler's answer, not an error line (#1220)", async ({
    page,
  }) => {
    const dialog = await openWebhookEvent(page, SAMPLE_EVENTS.captureDenied);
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
