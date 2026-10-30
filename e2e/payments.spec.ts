import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import {
  PROXY,
  approveOrder,
  authed,
  capture,
  createOrder,
} from "./support/api";
import { expectNoSeriousA11yViolations } from "./support/axe";
import { focusByTab } from "./support/focus";
import { waitForSoftNavigation } from "./support/navigation";
import {
  SAMPLE_EVENTS,
  SAMPLE_NAMES,
  SAMPLE_ORDERS,
  SAMPLE_TRANSACTIONS,
} from "@/lib/sample-ids";

/** Where the seeded capture's "Webhook fired" entry opens its delivery. */
const CAPTURE_EVENT_HREF = `/dashboard/webhooks?event=${SAMPLE_EVENTS.captureCompleted}`;

/**
 * The timeline's link to the seeded capture delivery, once every "Webhook
 * fired" link in `scope` is checked to open one delivery by its id. Found by
 * href rather than position: other deliveries can name the same payment.
 */
async function captureDeliveryLink(scope: Page | Locator): Promise<Locator> {
  const fired = scope.getByRole("link", { name: "Webhook fired" });
  await expect(fired.first()).toBeVisible();
  const hrefs = await fired.evaluateAll((links) =>
    links.map((link) => link.getAttribute("href") ?? ""),
  );
  for (const href of hrefs) {
    expect(href).toMatch(/^\/dashboard\/webhooks\?event=[^&]+$/);
  }
  expect(hrefs).toContain(CAPTURE_EVENT_HREF);
  return fired.nth(hrefs.indexOf(CAPTURE_EVENT_HREF));
}

test.describe("Payments", () => {
  test("the old /dashboard/orders URL permanently redirects here", async ({
    page,
  }) => {
    // The route was renamed Orders → Payments; old links and bookmarks must
    // keep working, filters included (redirects pass the query through).
    await page.goto(`/dashboard/orders?q=${SAMPLE_ORDERS.chenCaptured}`);
    await expect(page).toHaveURL(
      new RegExp(`/dashboard/payments\\?q=${SAMPLE_ORDERS.chenCaptured}`),
    );
    await expect(
      page.getByRole("link", { name: SAMPLE_ORDERS.chenCaptured, exact: true }),
    ).toBeVisible();
  });

  test("lists seeded orders with pagination summary", async ({ page }) => {
    await page.goto("/dashboard/payments");
    await expect(page.getByText(/\d+ payments/)).toBeVisible();
    // The seeded order may sit on any page as tests create newer orders —
    // find it through the search filter (position-independent).
    await page.goto(`/dashboard/payments?q=${SAMPLE_ORDERS.chenCaptured}`);
    await expect(
      page.getByRole("link", { name: SAMPLE_ORDERS.chenCaptured, exact: true }),
    ).toBeVisible();
  });

  test("expanding a row shows the payment timeline (keyboard-accessible)", async ({
    page,
  }) => {
    await page.goto(`/dashboard/payments?q=${SAMPLE_ORDERS.chenCaptured}`);
    // The accessible name flips Expand→Collapse on toggle, so match both.
    const expander = page.getByRole("button", {
      name: new RegExp(`timeline for payment ${SAMPLE_ORDERS.chenCaptured}`),
    });
    await expect(expander).toBeVisible();
    await expect(expander).toHaveAttribute("aria-expanded", "false");
    await expander.click();
    await expect(expander).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByText("Payment timeline")).toBeVisible();
    // A completed ORDER keeps capture language — that lifecycle is real.
    await expect(page.getByText("Payment captured").first()).toBeVisible();
  });

  test("the expanded row's webhook entry links to its delivery (#1261)", async ({
    page,
  }) => {
    await page.goto(`/dashboard/payments?q=${SAMPLE_ORDERS.chenCaptured}`);
    await page
      .getByRole("button", {
        name: new RegExp(`timeline for payment ${SAMPLE_ORDERS.chenCaptured}`),
      })
      .click();
    const fired = await captureDeliveryLink(page);
    // Every webhook label reads the same, so the detail line tells them apart.
    await expect(fired).toHaveAccessibleDescription(
      /^PAYMENT\.CAPTURE\.COMPLETED → DELIVERED/,
    );
    // Only deliveries are links: the lifecycle steps stay text.
    await expect(page.getByText("Payment captured").first()).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Payment captured" }),
    ).toHaveCount(0);

    await fired.click();
    await waitForSoftNavigation(
      page,
      (url) => url.searchParams.get("event") === SAMPLE_EVENTS.captureCompleted,
    );
    await expect(page.getByRole("dialog")).toContainText(
      SAMPLE_EVENTS.captureCompleted,
    );
  });

  test("the payment page's webhook entry is a described link a keyboard reaches and opens (#1261)", async ({
    page,
  }) => {
    await page.goto(`/dashboard/payments/${SAMPLE_ORDERS.chenCaptured}`);
    const fired = await captureDeliveryLink(page);
    await expect(fired).toHaveAccessibleDescription(
      /^PAYMENT\.CAPTURE\.COMPLETED → DELIVERED/,
    );
    for (const step of [
      "Order created",
      "Payer approved",
      "Payment captured",
    ]) {
      await expect(page.getByRole("link", { name: step })).toHaveCount(0);
    }
    // At least 24 by 24 CSS pixels, padding included.
    const box = await fired.boundingBox();
    expect(box?.height).toBeGreaterThanOrEqual(24);
    expect(box?.width).toBeGreaterThanOrEqual(24);
    await expectNoSeriousA11yViolations(
      page,
      `/dashboard/payments/${SAMPLE_ORDERS.chenCaptured} with its timeline links`,
    );

    await focusByTab(page, fired);
    await page.keyboard.press("Enter");
    await waitForSoftNavigation(
      page,
      (url) => url.searchParams.get("event") === SAMPLE_EVENTS.captureCompleted,
    );
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText(SAMPLE_EVENTS.captureCompleted);
    await expect(
      dialog.getByRole("button", { name: "Close event details" }),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  });

  test("order id links to the detail page", async ({ page }) => {
    await page.goto(`/dashboard/payments?q=${SAMPLE_ORDERS.chenCaptured}`);
    await page
      .getByRole("link", { name: SAMPLE_ORDERS.chenCaptured, exact: true })
      .click();
    await waitForSoftNavigation(
      page,
      new RegExp(`/dashboard/payments/${SAMPLE_ORDERS.chenCaptured}`),
    );
    await expect(
      page.getByText(SAMPLE_ORDERS.chenCaptured).first(),
    ).toBeVisible();
    // Order detail keeps "Captured" — an order's capture is a real event.
    await expect(page.getByText("Captured", { exact: true })).toBeVisible();
  });

  test("a vanished order redirects to the list with a notice", async ({
    page,
  }) => {
    await page.goto("/dashboard/payments/ORD-DOESNOTEXIST");
    // A 307 that goto follows. While the page streamed under a
    // dashboard-wide loading.tsx (until #1200) it was a second load after the
    // one goto waited for (a meta refresh Next turns into
    // location.replace()), so it is waited for, not asserted (#930): a
    // loader added above this page later brings that shape back.
    await page.waitForURL(/\/dashboard\/payments\?missing=/);
    await expect(page.getByText(/ORD-DOESNOTEXIST/)).toBeVisible();
  });

  test("orders created via the emulator appear in the list", async ({
    page,
    request,
  }) => {
    const res = await request.post("/api/mock/v2/checkout/orders", {
      headers: await authed(request),
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "77.77" } }],
      },
    });
    const { id } = (await res.json()) as { id: string };

    await page.goto("/dashboard/payments");
    // The id also shows in the sidebar activity feed — assert the table link.
    await expect(
      page.getByRole("link", { name: id, exact: true }),
    ).toBeVisible();
  });

  test("a reporting transaction shows no intent, its reference pair, and no actions", async ({
    page,
  }) => {
    // The sample dataset seeds a Transaction Search reporting record — the
    // same shape a real sync writes — so this branch is testable offline.
    await page.goto(`/dashboard/payments?q=${SAMPLE_TRANSACTIONS.completed}`);
    const row = page.locator("tr", {
      has: page.getByRole("link", {
        name: SAMPLE_TRANSACTIONS.completed,
        exact: true,
      }),
    });
    // Labelled by what it is; no invented CAPTURE/AUTHORIZE anywhere.
    await expect(row.getByText("Transaction", { exact: true })).toBeVisible();
    await expect(row.getByText(/CAPTURE|AUTHORIZE/)).toHaveCount(0);
    // The reference pair renders as what PayPal said it is (ODR → order).
    await expect(
      row.getByText(`order ${SAMPLE_TRANSACTIONS.referencedOrder}`),
    ).toBeVisible();
    // No lifecycle buttons: a transaction_id is not necessarily a capture id.
    await expect(
      row.getByRole("button", { name: /Refund|Capture|Authorize|Void|Settle/ }),
    ).toHaveCount(0);
    // And the cell says so in words, to a screen reader as well as on
    // screen: a bare dash here announced as nothing at all (#482). Chromium
    // joins the visually hidden reason with a space, so the separator is
    // matched loosely and the words are not.
    const actions = row.getByRole("cell").last();
    await expect(actions).toHaveText(/^no actions/);
    await expect(actions).toHaveAccessibleName(
      /^no actions\s?\. A Transaction Search reporting row\. PayPal Emulator drives the Orders v2 lifecycle only/,
    );
    // A sighted keyboard user reaches the reason too: Tab from the row's
    // last link lands on the word, and focus shows the reason as a tooltip,
    // which a `title` never did.
    const reason = actions.getByText(/^A Transaction Search reporting row\./);
    await expect(reason).toHaveCSS("opacity", "0");
    await row.getByRole("link", { name: SAMPLE_NAMES.syncedBuyer }).focus();
    await page.keyboard.press("Tab");
    await expect(actions.locator(":focus")).toHaveText(/^no actions/);
    await expect(reason).toHaveCSS("opacity", "1");

    // The expanded timeline speaks reporting language: status S means the
    // transaction completed successfully, not that it was a capture.
    await row
      .getByRole("button", {
        name: new RegExp(
          `timeline for payment ${SAMPLE_TRANSACTIONS.completed}`,
        ),
      })
      .click();
    await expect(page.getByText("Transaction completed")).toBeVisible();
    await expect(page.getByText("Reported successful by PayPal")).toBeVisible();
    await expect(page.getByText(/captured/i)).toHaveCount(0);

    // Detail page: a Type card instead of an Intent card, reference intact,
    // and the same neutral wording — never "Captured".
    await page.goto(`/dashboard/payments/${SAMPLE_TRANSACTIONS.completed}`);
    await expect(page.getByText("Type", { exact: true })).toBeVisible();
    await expect(page.getByText("Intent", { exact: true })).toHaveCount(0);
    await expect(page.getByText(/Intent:/)).toHaveCount(0);
    await expect(
      page.getByText(`order ${SAMPLE_TRANSACTIONS.referencedOrder}`),
    ).toBeVisible();
    await expect(page.getByText("Transaction completed")).toBeVisible();
    await expect(page.getByText(/captured/i)).toHaveCount(0);
  });

  test("separates PayPal Emulator's row key from PayPal's transaction id", async ({
    page,
  }) => {
    // PayPal documents that a transaction ID is not unique in the reporting
    // system, so it cannot address one row. PayPal Emulator keys rows itself; the UI
    // must never blur the two together.
    await page.goto(`/dashboard/payments?q=${SAMPLE_TRANSACTIONS.completed}`);

    // The list shows PayPal's id — the one a developer recognises — under a
    // column that says whose id it is, plus the event code that tells rows
    // sharing a transaction_id apart.
    const row = page.locator("tr", {
      has: page.getByRole("link", {
        name: SAMPLE_TRANSACTIONS.completed,
        exact: true,
      }),
    });
    await expect(
      page.getByRole("columnheader", { name: "PayPal ID" }),
    ).toBeVisible();
    await expect(row.getByText("event T0006")).toBeVisible();

    // Following the link lands on a URL keyed by the ROW, not by the
    // transaction id — and the two are visibly different values.
    await row
      .getByRole("link", { name: SAMPLE_TRANSACTIONS.completed })
      .click();
    await waitForSoftNavigation(page, /\/dashboard\/payments\/.+/);
    const rowKey = decodeURIComponent(
      new URL(page.url()).pathname.split("/").pop() ?? "",
    );
    expect(rowKey).not.toBe(SAMPLE_TRANSACTIONS.completed);
    expect(rowKey).toContain(SAMPLE_TRANSACTIONS.completed);

    // Both ids are on the page, each behind a label naming whose it is.
    await expect(page.getByText("PayPal transaction ID")).toBeVisible();
    // exact: the copy control beside it is named "Copy PayPal Emulator row key".
    await expect(
      page.getByText("PayPal Emulator row key", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText(rowKey, { exact: true })).toBeVisible();

    // A pre-row-key link — the bare transaction_id — still resolves while it
    // identifies exactly one row.
    await page.goto(`/dashboard/payments/${SAMPLE_TRANSACTIONS.completed}`);
    await expect(
      page.getByText("PayPal Emulator row key", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText(rowKey, { exact: true })).toBeVisible();
  });

  test("labels each row by what it is, with intent only on orders", async ({
    page,
    request,
  }) => {
    const res = await request.post("/api/mock/v2/checkout/orders", {
      headers: await authed(request),
      data: {
        intent: "AUTHORIZE",
        purchase_units: [{ amount: { currency_code: "USD", value: "88.88" } }],
      },
    });
    const { id } = (await res.json()) as { id: string };

    await page.goto(`/dashboard/payments?q=${id}`);
    const row = page.locator("tr", {
      has: page.getByRole("link", { name: id, exact: true }),
    });
    // Offline rows are Orders v2 orders: the Type column names the model and
    // shows the intent the order was genuinely created with.
    await expect(row.getByText("Order · AUTHORIZE")).toBeVisible();

    // Same on the detail page — the Intent card reflects the real value.
    await page.goto(`/dashboard/payments/${id}`);
    await expect(page.getByText("Intent", { exact: true })).toBeVisible();
    await expect(page.getByText("AUTHORIZE").first()).toBeVisible();
  });

  test("a page past the last one says so, instead of claiming there are none", async ({
    page,
  }) => {
    // ?page=99 has no rows, but the integration plainly HAS payments — the
    // first-run "create one from the Test Lab" state would send the developer
    // off to fix a problem they don't have.
    await page.goto("/dashboard/payments?page=99");
    await expect(
      page.getByText(
        /Page 99 doesn't exist: there are \d+ payments? across \d+ pages?\./,
      ),
    ).toBeVisible();
    await expect(page.getByText("No payments yet.")).toHaveCount(0);
    await expect(page.getByText("No payments match your filters.")).toHaveCount(
      0,
    );

    // The way out is on the state itself, and it lands on real rows.
    await page.getByRole("link", { name: "Go to page 1" }).click();
    await waitForSoftNavigation(page, /\/dashboard\/payments$/);
    await expect(page.locator("tbody tr").first()).toBeVisible();
  });

  test("an out-of-range page keeps its filters on the way back", async ({
    page,
  }) => {
    await page.goto(
      `/dashboard/payments?q=${SAMPLE_ORDERS.chenCaptured}&page=42`,
    );
    await expect(page.getByText(/Page 42 doesn't exist/)).toBeVisible();
    await page.getByRole("link", { name: "Go to page 1" }).click();
    await waitForSoftNavigation(
      page,
      new RegExp(`/dashboard/payments\\?q=${SAMPLE_ORDERS.chenCaptured}$`),
    );
    await expect(
      page.getByRole("link", { name: SAMPLE_ORDERS.chenCaptured, exact: true }),
    ).toBeVisible();
  });

  test("a reversed date range says so, rather than looking like no matches", async ({
    page,
  }) => {
    // from later than to can never match anything — the generic no-match copy
    // sends the developer looking for missing data instead of at their dates.
    await page.goto("/dashboard/payments?from=2025-06-01&to=2025-01-01");
    await expect(page.getByText("The date range is reversed.")).toBeVisible();
    await expect(
      page.getByText(/“From” \(2025-06-01\) is later than “to” \(2025-01-01\)/),
    ).toBeVisible();
    await expect(page.getByText("No payments match your filters.")).toHaveCount(
      0,
    );

    // A range the right way round is the ordinary no-match state again.
    await page.goto("/dashboard/payments?from=2020-01-01&to=2020-01-02");
    await expect(
      page.getByText("No payments match your filters."),
    ).toBeVisible();
    await expect(page.getByText("The date range is reversed.")).toHaveCount(0);
  });
});

// #1223: the payment page's object tabs. Overview is the page as it was; the
// other three are the order as the app receives it, the calls that named it
// and the deliveries that named it.
test.describe("Payment object tabs", () => {
  test("a captured order: its JSON is the proxy's answer, its Logs list its calls, its Events its deliveries", async ({
    page,
    request,
  }) => {
    // Created through the recording proxy, so the create is a call the
    // Logs tab can list.
    const { id } = await createOrder(request, {
      base: PROXY,
      amount: "61.23",
    });
    await approveOrder(request, id);
    expect((await capture(request, id)).status()).toBe(201);
    const fromProxy = (await (
      await request.get(`${PROXY}/v2/checkout/orders/${id}`, {
        headers: await authed(request),
      })
    ).json()) as { id: string; status: string };
    expect(fromProxy.status).toBe("COMPLETED");

    await page.goto(`/dashboard/payments/${id}?tab=json`);
    const tabs = page.getByRole("tablist", { name: "Payment views" });
    await expect(
      tabs.getByRole("tab", { name: /^Resource JSON/ }),
    ).toHaveAttribute("aria-selected", "true");
    const json = page.getByRole("group", { name: "Order JSON" });
    await expect(json).toContainText(`"id": "${id}"`);
    await expect(json).toContainText(`"status": "COMPLETED"`);
    await expect(json).toContainText(`/api/paypal/v2/checkout/orders/${id}`);

    await tabs.getByRole("tab", { name: "Logs" }).click();
    await waitForSoftNavigation(page, /\?tab=logs$/);
    const calls = page.locator("section", {
      has: page.getByRole("heading", { name: "Recorded API calls" }),
    });
    await expect(
      calls.getByRole("link", { name: "/v2/checkout/orders", exact: true }),
    ).toHaveAttribute("href", /\/dashboard\/requests\?log=/);
    await expect(
      calls.getByRole("link", { name: /calls? that named this id/ }),
    ).toHaveAttribute("href", new RegExp(`resource=${id}&kind=order`));

    await tabs.getByRole("tab", { name: "Events" }).click();
    await waitForSoftNavigation(page, /\?tab=events$/);
    const deliveries = page.locator("section", {
      has: page.getByRole("heading", { name: "Webhook deliveries" }),
    });
    // The emulator fires its events without waiting on them, so the tab is
    // reloaded until both have been stored. Its buyer approval sends no
    // CHECKOUT.ORDER.APPROVED today (lib/emulator/handlers/approve.ts), so
    // the order's own deliveries are its completion and its capture.
    await expect(async () => {
      await page.reload();
      for (const type of [
        "CHECKOUT.ORDER.COMPLETED",
        "PAYMENT.CAPTURE.COMPLETED",
      ]) {
        await expect(
          deliveries.getByRole("link", { name: type }).first(),
        ).toHaveAttribute("href", /^\/dashboard\/webhooks\?event=/, {
          timeout: 2_000,
        });
      }
    }).toPass({ timeout: 20_000 });
    await expectNoSeriousA11yViolations(
      page,
      `/dashboard/payments/${id}?tab=events`,
    );
  });

  test("Overview stays the default, ?tab= survives a reload, and the tabs follow the ARIA pattern", async ({
    page,
  }) => {
    const id = SAMPLE_ORDERS.chenCaptured;
    await page.goto(`/dashboard/payments/${id}`);
    const tabs = page.getByRole("tablist", { name: "Payment views" });
    const overview = tabs.getByRole("tab", { name: "Overview" });
    await expect(overview).toHaveAttribute("aria-selected", "true");
    await expect(page.getByText("Payment timeline")).toBeVisible();
    // The calls moved to Logs: the Overview no longer lists them.
    await expect(
      page.getByRole("heading", { name: "Recorded API calls" }),
    ).toHaveCount(0);

    await overview.focus();
    await page.keyboard.press("End");
    await waitForSoftNavigation(page, `/dashboard/payments/${id}?tab=events`);
    const events = tabs.getByRole("tab", { name: "Events" });
    await expect(events).toBeFocused();
    await expect(events).toHaveAttribute(
      "aria-controls",
      "payment-panel-events",
    );
    await expect(overview).toHaveAttribute("tabindex", "-1");
    await page.reload();
    await expect(events).toHaveAttribute("aria-selected", "true");
    await page.goto(`/dashboard/payments/${id}?tab=nope`);
    await expect(overview).toHaveAttribute("aria-selected", "true");
  });

  test("Open in API Explorer opens the order's GET with its id in the path", async ({
    page,
  }) => {
    const id = SAMPLE_ORDERS.chenCaptured;
    await page.goto(`/dashboard/payments/${id}`);
    await page.getByRole("link", { name: /^Open in API Explorer/ }).click();
    await waitForSoftNavigation(page, /\/dashboard\/explorer\?/);
    await expect(page.getByLabel("id (required)", { exact: true })).toHaveValue(
      id,
    );
    await page
      .getByRole("button", { name: "GET /v2/checkout/orders/{id}" })
      .click();
    const response = page.getByRole("region", { name: "Response" });
    await expect(response).toContainText("200", { timeout: 15_000 });
    await expect(response).toContainText(id);
  });
});
