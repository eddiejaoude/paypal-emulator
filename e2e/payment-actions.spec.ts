import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { approvedOrder, createOrder } from "./support/api";
import { waitForSoftNavigation } from "./support/navigation";

/**
 * Money actions on the Orders page: capture, refund (with confirm),
 * authorize, and void (with confirm) — driven entirely from the table rows.
 *
 * @action captureOrderAction
 * @action refundOrderAction
 * @action authorizeOrderAction
 * @action captureAuthorizationAction
 * @action voidAuthorizationAction
 */

/**
 * What the toast names after a capture: both events it sends, in order
 * (#1267). Whole, because `toContainText` on the first name alone would
 * pass whether or not the second is named.
 */
const CAPTURE_SENT =
  "PAYMENT.CAPTURE.COMPLETED → CHECKOUT.ORDER.COMPLETED sent";

function orderRow(page: Page, orderId: string): Locator {
  return page.locator("tbody tr").filter({ hasText: orderId }).first();
}

/** Click a row action, re-clicking if a pre-hydration click was swallowed. */
async function clickRowAction(
  row: Locator,
  buttonName: string,
  effect: () => Promise<void>,
): Promise<void> {
  const button = row.getByRole("button", { name: buttonName, exact: true });
  await expect(button).toBeVisible();
  await expect(async () => {
    if (await button.isVisible()) await button.click();
    await effect();
  }).toPass({ timeout: 10_000 });
}

test.describe("Payments page actions", () => {
  test("capture then refund (with confirm) a CAPTURE-intent order", async ({
    page,
    request,
  }) => {
    const id = await approvedOrder(request, {
      intent: "CAPTURE",
      amount: "61.00",
    });

    await page.goto("/dashboard/payments");
    const row = orderRow(page, id);
    await expect(row.getByText("APPROVED", { exact: true })).toBeVisible();

    await clickRowAction(row, "Capture", async () => {
      await expect(row.getByText("COMPLETED", { exact: true })).toBeVisible({
        timeout: 2_000,
      });
    });

    // Refund backs out on Keep…
    await clickRowAction(row, "Refund", async () => {
      await expect(
        row.getByText("Refund this capture? It cannot be undone."),
      ).toBeVisible({
        timeout: 2_000,
      });
    });
    await row.getByRole("button", { name: "Keep" }).click();
    await expect(row.getByText("COMPLETED", { exact: true })).toBeVisible();

    // …and goes through on confirm
    await clickRowAction(row, "Refund", async () => {
      await expect(
        row.getByText("Refund this capture? It cannot be undone."),
      ).toBeVisible({
        timeout: 2_000,
      });
    });
    await row.getByRole("button", { name: "Yes, refund" }).click();
    await expect(row.getByText("REFUNDED", { exact: true })).toBeVisible();

    // Both clicks are on API Requests (#1239), each as a dashboard action:
    // neither went through the recording proxy, and neither is the app's.
    // One row opens at a time, so each sentence below is that row's.
    await page.goto("/dashboard/requests");
    const captureRow = page
      .locator("tbody tr")
      .filter({ hasText: `/v2/checkout/orders/${id}/capture` })
      .first();
    await captureRow
      .getByRole("button", { name: /Expand request POST/ })
      .click();
    await expect(
      page.getByText(/^Sent by PayPal Emulator \(Dashboard action\)/),
    ).toBeVisible();
    const refundRow = page
      .locator("tbody tr")
      .filter({ hasText: /\/v2\/payments\/captures\/[^/]+\/refund/ })
      .first();
    await refundRow
      .getByRole("button", { name: /Expand request POST/ })
      .click();
    await expect(
      refundRow.getByRole("button", { name: /Collapse request POST/ }),
    ).toBeVisible();
    await expect(
      page.getByText(/^Sent by PayPal Emulator \(Dashboard action\)/),
    ).toBeVisible();
  });

  test("a capture costs exactly one server render", async ({
    page,
    request,
  }) => {
    // #24: the row's button called `router.refresh()` after an action that had
    // already revalidated the dashboard layout, so one click re-rendered the
    // whole tree TWICE — the action's own response, then a second RSC GET for
    // the same data. Next's docs: a Server Function's `revalidatePath`
    // "updates the UI immediately (if viewing the affected path)".
    //
    // The SSE stream is cut for the duration: a capture fires
    // PAYMENT.CAPTURE.COMPLETED, and the header's stream listener refreshes
    // for received webhooks — a legitimate render that has nothing to do with
    // the button, and the only other thing that could produce one here.
    // Matched by path: the stream URL carries a `since` query (#1067).
    await page.route(
      (url) => url.pathname === "/api/paypal-emulator/stream",
      (route) => route.abort(),
    );

    const id = await approvedOrder(request, {
      intent: "CAPTURE",
      amount: "62.00",
    });

    await page.goto("/dashboard/payments");
    const row = orderRow(page, id);
    await expect(row.getByText("APPROVED", { exact: true })).toBeVisible();
    // One click, exactly once: `clickRowAction` re-clicks a swallowed
    // pre-hydration click, and a second press would be a second render to
    // account for. The header trigger's `data-hydrated` is the point from
    // which the first press is guaranteed to land (#121, #135).
    await expect(page.getByRole("button", { name: /Search/ })).toHaveAttribute(
      "data-hydrated",
      "true",
    );

    const actionPosts: string[] = [];
    const refreshGets: string[] = [];
    page.on("request", (req) => {
      const headers = req.headers();
      if (req.method() === "POST" && headers["next-action"]) {
        actionPosts.push(req.url());
        return;
      }
      // An RSC GET is either a router PREFETCH (the sidebar's links, re-armed
      // every time the tree re-renders — normal, and not a render of this
      // page) or a refresh. Only the second kind says the client asked for
      // the tree again, and only the prefetch headers tell them apart.
      const isPrefetch = Object.keys(headers).some((h) =>
        h.startsWith("next-router-prefetch"),
      );
      if (req.method() === "GET" && headers["rsc"] === "1" && !isPrefetch) {
        refreshGets.push(req.url());
      }
    });

    await row.getByRole("button", { name: "Capture", exact: true }).click();
    await expect(row.getByText("COMPLETED", { exact: true })).toBeVisible();
    // The settle signal is the success toast. `PaymentActions.run` pushes it
    // from the `onSuccess` it hands `useServerAction`
    // (components/dashboard/payment-actions.tsx), the callback the old
    // `router.refresh()` ran straight after (a292a29c), so once it is on
    // screen a refresh, if there is one, has been dispatched. One frame and
    // one task more let the router turn that dispatch into its GET before
    // anything is counted (#535).
    await expect(
      page.getByRole("status", { name: "Action updates" }),
    ).toContainText(CAPTURE_SENT);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => setTimeout(resolve, 0)),
        ),
    );

    expect(actionPosts).toHaveLength(1);
    expect(refreshGets).toEqual([]);
  });

  test("capture announces the webhook it fired; a refused refund alerts", async ({
    page,
    request,
  }) => {
    const id = await approvedOrder(request, {
      intent: "CAPTURE",
      amount: "65.00",
    });

    await page.goto("/dashboard/payments");
    const row = orderRow(page, id);
    const announced = page.getByRole("status", { name: "Action updates" });

    // The row turning COMPLETED never says which webhook the developer's
    // handler just received. The toast names it.
    await clickRowAction(row, "Capture", async () => {
      await expect(announced).toContainText(CAPTURE_SENT, {
        timeout: 2_000,
      });
    });
    await expect(announced).toContainText("Payment captured");

    // A refund the client itself refuses never reaches the server, and is
    // announced assertively rather than as an unannounced 11px span.
    await row.getByRole("button", { name: "Refund", exact: true }).click();
    await row.getByRole("spinbutton", { name: "Refund amount" }).fill("999.00");
    const confirmRefund = row.getByRole("button", { name: "Yes, refund" });
    await confirmRefund.click();

    const alerted = page.getByRole("alert", { name: "Action errors" });
    await expect(alerted).toContainText("Only 65.00 remains refundable");
    // …and the payment is untouched: the refund never happened.
    await expect(row.getByText("COMPLETED", { exact: true })).toBeVisible();

    // Errors stay put, but the stack is capped at three so it can never
    // grow over the table: a fourth pushes the oldest out.
    const dismissals = alerted.getByRole("button", {
      name: "Dismiss notification",
    });
    for (let attempt = 0; attempt < 3; attempt++) await confirmRefund.click();
    await expect(dismissals).toHaveCount(3);

    await dismissals.first().click();
    await expect(dismissals).toHaveCount(2);
  });

  test("PENDING rows offer Approve as a button, not an underlined link", async ({
    page,
    request,
  }) => {
    const { id } = await createOrder(request, {
      intent: "CAPTURE",
      amount: "62.00",
    });

    await page.goto("/dashboard/payments");
    const row = orderRow(page, id);
    await expect(row.getByText("PENDING", { exact: true })).toBeVisible();

    // Buyer approval is the one thing that has to happen next, so it carries
    // the same weight as Capture and Refund rather than reading as body copy.
    await expect(
      row.getByRole("link", { name: "Approve", exact: true }),
    ).toHaveCount(0);
    const approve = row.getByRole("button", { name: "Approve", exact: true });
    await expect(approve).toBeVisible();

    // …and it still soft-navigates, so the overlay interception applies.
    await expect(async () => {
      await approve.click();
      await page.waitForURL(new RegExp(`/approve\\?token=${id}`), {
        timeout: 2_000,
      });
    }).toPass({ timeout: 10_000 });
    // From the dashboard the approval renders as an overlay over the table
    const dialog = page.getByRole("dialog", {
      name: "Simulated buyer approval",
    });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("$62.00")).toBeVisible();
  });

  test("authorize then capture the authorization from the row", async ({
    page,
    request,
  }) => {
    const id = await approvedOrder(request, {
      intent: "AUTHORIZE",
      amount: "63.00",
    });

    await page.goto("/dashboard/payments");
    const row = orderRow(page, id);

    await clickRowAction(row, "Authorize", async () => {
      await expect(row.getByText("AUTHORIZED", { exact: true })).toBeVisible({
        timeout: 2_000,
      });
    });

    await clickRowAction(row, "Capture", async () => {
      await expect(row.getByText("COMPLETED", { exact: true })).toBeVisible({
        timeout: 2_000,
      });
    });
  });

  test("void an authorization with confirm; terminal rows show no actions", async ({
    page,
    request,
  }) => {
    const id = await approvedOrder(request, {
      intent: "AUTHORIZE",
      amount: "64.00",
    });

    await page.goto("/dashboard/payments");
    const row = orderRow(page, id);

    await clickRowAction(row, "Authorize", async () => {
      await expect(row.getByText("AUTHORIZED", { exact: true })).toBeVisible({
        timeout: 2_000,
      });
    });

    await clickRowAction(row, "Void", async () => {
      await expect(
        row.getByText(
          "Void this authorization? It releases the reserved funds.",
        ),
      ).toBeVisible({
        timeout: 2_000,
      });
    });
    await row.getByRole("button", { name: "Yes, void" }).click();
    await expect(row.getByText("VOIDED", { exact: true })).toBeVisible();

    // Terminal: no money buttons remain on the row, and the cell SAYS so
    // rather than rendering a dash a screen reader announces as nothing
    // (#337). Absent buttons alone cannot tell an inert row from a broken
    // one.
    await expect(row.getByRole("button", { name: "Capture" })).toHaveCount(0);
    await expect(row.getByRole("button", { name: "Refund" })).toHaveCount(0);
    await expect(row.getByText("no actions")).toBeVisible();
  });

  test("an order's detail page offers the actions its row offers", async ({
    page,
    request,
  }) => {
    const id = await approvedOrder(request, {
      intent: "CAPTURE",
      amount: "69.00",
    });

    await page.goto(`/dashboard/payments/${id}`);

    // The two copy controls each name the id they take: one is a PayPal id,
    // the other is PayPal Emulator's row key and must never reach a PayPal API.
    await expect(
      page.getByRole("button", { name: "Copy PayPal ID" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Copy PayPal Emulator row key" }),
    ).toBeVisible();

    // A COMPLETED order used to offer Refund in the table and nothing here.
    await expect(async () => {
      await page.getByRole("button", { name: "Capture", exact: true }).click();
      await expect(page.getByText("COMPLETED", { exact: true })).toBeVisible({
        timeout: 2_000,
      });
    }).toPass({ timeout: 10_000 });

    await page.getByRole("button", { name: "Refund", exact: true }).click();
    await expect(
      page.getByText("Refund this capture? It cannot be undone."),
    ).toBeVisible();
    await page.getByRole("button", { name: "Yes, refund" }).click();
    await expect(page.getByText("REFUNDED", { exact: true })).toBeVisible();
  });

  test("capture and refund toasts link to the row they touched", async ({
    page,
    request,
  }) => {
    const id = await approvedOrder(request, {
      intent: "CAPTURE",
      amount: "67.00",
    });

    // Installed before the load so the toast's dismiss timer is the fake one,
    // and the window focus holds open is crossed below without waiting it out
    // for real (#535).
    await page.clock.install();
    await page.goto("/dashboard/payments");
    const row = orderRow(page, id);
    const announced = page.getByRole("status", { name: "Action updates" });

    await clickRowAction(row, "Capture", async () => {
      await expect(announced).toContainText(CAPTURE_SENT, {
        timeout: 2_000,
      });
    });

    // Naming the payment and leaving the developer to find it was the gap:
    // the confirmation carries the click, inside the announced region.
    const link = announced.getByRole("link", { name: "View payment" });
    await expect(link).toBeVisible();

    // Reachable, not just present: focus holds the dismiss window open. The
    // jump is the assertion: 4s is the success window (SUCCESS_DISMISS_MS,
    // components/ui/toast.tsx), so a card that still auto-dismissed would be
    // gone once the clock passes it, and the link unclickable.
    await link.focus();
    await page.clock.fastForward(5_000);
    await expect(link).toBeFocused();

    await link.click();
    await waitForSoftNavigation(
      page,
      new RegExp(`/dashboard/payments/${id}(\\?|$)`),
    );
    await expect(
      page.getByText("PayPal Emulator row key", { exact: true }),
    ).toBeVisible();
    // Followed, so it has said its piece: the card doesn't hang over the page
    // it just navigated to.
    await expect(announced.getByRole("link")).toHaveCount(0);

    // On the row's OWN page the link is suppressed — a toast offering the
    // page you are already reading is noise, not navigation.
    await page.getByRole("button", { name: "Refund", exact: true }).click();
    await page.getByRole("button", { name: "Yes, refund" }).click();
    await expect(announced).toContainText("PAYMENT.CAPTURE.REFUNDED sent");
    await expect(announced.getByRole("link")).toHaveCount(0);

    // Refund reports its own row, so the suppression above is a decision
    // about WHERE the toast was raised, not a missing href: from the table,
    // the same action links to the payment it refunded.
    const other = await approvedOrder(request, {
      intent: "CAPTURE",
      amount: "68.00",
    });
    await page.goto("/dashboard/payments");
    const otherRow = orderRow(page, other);
    await clickRowAction(otherRow, "Capture", async () => {
      await expect(
        otherRow.getByText("COMPLETED", { exact: true }),
      ).toBeVisible({ timeout: 2_000 });
    });
    await otherRow.getByRole("button", { name: "Refund", exact: true }).click();
    await otherRow.getByRole("button", { name: "Yes, refund" }).click();
    await expect(announced).toContainText("PAYMENT.CAPTURE.REFUNDED sent");
    // The newest card: the capture toast above carries its own link.
    await expect(
      announced.getByRole("link", { name: "View payment" }).last(),
    ).toHaveAttribute("href", `/dashboard/payments/${other}`);
  });
});

test.describe("Action feedback under reduced motion", () => {
  test.use({ contextOptions: { reducedMotion: "reduce" } });

  test("the toast arrives in place, with nothing to animate", async ({
    page,
    request,
  }) => {
    const id = await approvedOrder(request, {
      intent: "CAPTURE",
      amount: "66.00",
    });

    await page.goto("/dashboard/payments");
    const row = orderRow(page, id);
    const toast = page
      .getByRole("status", { name: "Action updates" })
      .locator("div")
      .first();

    await clickRowAction(row, "Capture", async () => {
      await expect(toast).toBeVisible({ timeout: 2_000 });
    });

    // No slide and no fade: the card is rendered at its final position with
    // no transition at all, rather than transitioning faster.
    await expect(toast).toHaveCSS("transition-duration", "0s");
    await expect(toast).toHaveCSS("opacity", "1");
  });
});
