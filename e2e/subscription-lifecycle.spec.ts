import { createClient } from "@libsql/client";
import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { expectNoSeriousA11yViolations, fitToViewport } from "./support/axe";
import { E2E_DATA_DIRS } from "./support/data-dirs.mjs";
import { openSimulateMenu, simulate } from "./support/simulate";
import { focusByTab } from "./support/focus";
import { waitForSoftNavigation } from "./support/navigation";
import {
  MOCK,
  PROXY,
  approveOrder,
  approvedSubscription,
  authed,
  createSubscription,
} from "./support/api";
import {
  SAMPLE_EVENTS,
  SAMPLE_PLANS,
  SAMPLE_PLAN_NAMES,
  SAMPLE_SUBSCRIBERS,
} from "@/lib/sample-ids";
import { at } from "@/tests/support/at";
import { fmtDate } from "@/lib/format";

/**
 * Subscription lifecycle: the emulator's suspend/cancel/activate endpoints
 * (real guards, real 204s, real webhooks) and the Subscriptions page's
 * per-subscriber actions including offline time-travel.
 *
 * @action approveSubscriber
 * @action suspendSubscriber
 * @action cancelSubscriber
 * @action reactivateSubscriber
 * @action reviseSubscriber
 * @action fireRenewal
 * @action advanceSubscriptionTo
 * @action failNextPayment
 * @action startBillingNow
 * @action expireSubscription
 * @action refundLastPayment
 * @action reverseLastPaymentByPayPal
 */

/**
 * Create AND buyer-approve a subscription whose `start_time` is a year out,
 * returning its id. Approval does not start billing, so it lands APPROVED —
 * the same thing real PayPal does with a future-dated subscription.
 */
async function futureDatedSubscription(
  request: APIRequestContext,
  email = "approved@test.example.com",
): Promise<string> {
  return approvedSubscription(request, {
    email,
    startTime: new Date(Date.now() + 365 * 86_400_000).toISOString(),
  });
}

async function subscriptionStatus(
  request: APIRequestContext,
  id: string,
): Promise<string> {
  const res = await request.get(`${MOCK}/v1/billing/subscriptions/${id}`, {
    headers: await authed(request),
  });
  expect(res.status()).toBe(200);
  return ((await res.json()) as { status: string }).status;
}

test.describe("Emulator subscription lifecycle API", () => {
  test("create returns APPROVAL_PENDING; buyer approval activates", async ({
    request,
  }) => {
    // Regression: the emulator used to return ACTIVE straight from create and
    // fire the ACTIVATED webhook without any buyer approval — real PayPal
    // returns APPROVAL_PENDING and only activates after approval.
    const created = await createSubscription(request, {
      email: "approval@test.example.com",
    });
    expect(created.status).toBe("APPROVAL_PENDING");
    expect(created.links?.some((l) => l.rel === "approve")).toBe(true);
    expect(await subscriptionStatus(request, created.id)).toBe(
      "APPROVAL_PENDING",
    );

    // Suspending before approval fails, exactly like production
    const earlySuspend = await request.post(
      `${MOCK}/v1/billing/subscriptions/${created.id}/suspend`,
      {
        headers: await authed(request),
        data: { reason: "Paused before approval" },
      },
    );
    expect(earlySuspend.status()).toBe(422);

    await approveOrder(request, created.id);
    expect(await subscriptionStatus(request, created.id)).toBe("ACTIVE");
  });

  test("suspend → activate → cancel walks the real lifecycle with 204s", async ({
    request,
  }) => {
    const id = await approvedSubscription(request, {
      email: "lifecycle@test.example.com",
    });
    expect(await subscriptionStatus(request, id)).toBe("ACTIVE");

    const suspend = await request.post(
      `${MOCK}/v1/billing/subscriptions/${id}/suspend`,
      { headers: await authed(request), data: { reason: "Customer paused" } },
    );
    expect(suspend.status()).toBe(204);
    expect(await subscriptionStatus(request, id)).toBe("SUSPENDED");

    const activate = await request.post(
      `${MOCK}/v1/billing/subscriptions/${id}/activate`,
      { headers: await authed(request) },
    );
    expect(activate.status()).toBe(204);
    expect(await subscriptionStatus(request, id)).toBe("ACTIVE");

    const cancel = await request.post(
      `${MOCK}/v1/billing/subscriptions/${id}/cancel`,
      {
        headers: await authed(request),
        data: { reason: "Customer cancelled" },
      },
    );
    expect(cancel.status()).toBe(204);
    expect(await subscriptionStatus(request, id)).toBe("CANCELLED");
  });

  test("status guards match real PayPal", async ({ request }) => {
    const id = await approvedSubscription(request, {
      email: "lifecycle@test.example.com",
    });

    // Activating an ACTIVE subscription fails business validation
    const activateActive = await request.post(
      `${MOCK}/v1/billing/subscriptions/${id}/activate`,
      { headers: await authed(request) },
    );
    expect(activateActive.status()).toBe(422);
    const body = (await activateActive.json()) as {
      details: Array<{ issue: string }>;
    };
    expect(at(body.details, 0).issue).toBe("SUBSCRIPTION_STATUS_INVALID");

    // Cancellation is terminal — nothing works afterwards
    await request.post(`${MOCK}/v1/billing/subscriptions/${id}/cancel`, {
      headers: await authed(request),
      data: { reason: "Customer cancelled" },
    });
    const suspendCancelled = await request.post(
      `${MOCK}/v1/billing/subscriptions/${id}/suspend`,
      { headers: await authed(request), data: { reason: "Customer paused" } },
    );
    expect(suspendCancelled.status()).toBe(422);
    const activateCancelled = await request.post(
      `${MOCK}/v1/billing/subscriptions/${id}/activate`,
      { headers: await authed(request) },
    );
    expect(activateCancelled.status()).toBe(422);
  });

  test("unknown subscription 404s; lifecycle actions honour idempotency", async ({
    request,
  }) => {
    const missing = await request.post(
      `${MOCK}/v1/billing/subscriptions/I-NOPE/suspend`,
      { headers: await authed(request), data: { reason: "Customer paused" } },
    );
    expect(missing.status()).toBe(404);

    // A replayed suspend returns the original 204 instead of 422ing on the
    // already-SUSPENDED guard.
    const id = await approvedSubscription(request, {
      email: "lifecycle@test.example.com",
    });
    const requestId = `e2e-sub-idem-${Date.now()}`;
    const first = await request.post(
      `${MOCK}/v1/billing/subscriptions/${id}/suspend`,
      {
        headers: { ...(await authed(request)), "PayPal-Request-Id": requestId },
        data: { reason: "Customer paused" },
      },
    );
    expect(first.status()).toBe(204);
    const replay = await request.post(
      `${MOCK}/v1/billing/subscriptions/${id}/suspend`,
      {
        headers: { ...(await authed(request)), "PayPal-Request-Id": requestId },
        data: { reason: "Customer paused" },
      },
    );
    expect(replay.status()).toBe(204);
    expect(replay.headers()["x-paypal-emulator-idempotent-replay"]).toBe("1");
  });

  test("lifecycle actions land in the webhook event feed", async ({
    request,
    page,
  }) => {
    const id = await approvedSubscription(request, {
      email: "lifecycle@test.example.com",
    });
    await request.post(`${MOCK}/v1/billing/subscriptions/${id}/suspend`, {
      headers: await authed(request),
      data: { reason: "Customer paused" },
    });

    await page.goto("/dashboard/webhooks");
    await expect(
      page
        .getByRole("row", {
          name: /Inspect BILLING\.SUBSCRIPTION\.SUSPENDED/,
        })
        .first(),
    ).toBeVisible();
  });

  test("a future start_time lands APPROVED on approval, not ACTIVE", async ({
    request,
  }) => {
    // PayPal's APPROVED means "the buyer said yes, billing has not started".
    // PayPal Emulator used to have no way to represent it (#5): approval always went
    // straight to ACTIVE, so the status the buyer's consent really produces
    // was unreachable.
    const id = await futureDatedSubscription(request);
    expect(await subscriptionStatus(request, id)).toBe("APPROVED");

    // Suspend and activate are ACTIVE-only / SUSPENDED-only respectively, so
    // both refuse an APPROVED subscription the way production does.
    for (const action of ["suspend", "activate"]) {
      const res = await request.post(
        `${MOCK}/v1/billing/subscriptions/${id}/${action}`,
        { headers: await authed(request), data: { reason: "No" } },
      );
      expect(res.status(), action).toBe(422);
      const body = (await res.json()) as { details: Array<{ issue: string }> };
      expect(at(body.details, 0).issue, action).toBe(
        "SUBSCRIPTION_STATUS_INVALID",
      );
    }

    // Cancel works: a merchant can cancel a subscription the buyer approved
    // but that has not started billing.
    const cancel = await request.post(
      `${MOCK}/v1/billing/subscriptions/${id}/cancel`,
      { headers: await authed(request), data: { reason: "Changed mind" } },
    );
    expect(cancel.status()).toBe(204);
    expect(await subscriptionStatus(request, id)).toBe("CANCELLED");
  });

  test("an EXPIRED subscription is terminal and preserved by the emulator", async ({
    request,
    page,
  }) => {
    const id = await approvedSubscription(request, {
      email: "lifecycle@test.example.com",
    });
    // The term running out is PayPal's clock, so it is a time-travel
    // simulation — driven here from the row's Simulate menu.
    await page.goto("/dashboard/subscriptions");
    const row = page.locator(`tr[id="${id}"]`);
    await expect(row).toBeVisible();
    await simulate(row, "Expire term");
    await row.getByRole("button", { name: "Yes, expire" }).click();
    await expect(row.getByText("EXPIRED", { exact: true })).toBeVisible();

    // The emulator reports the status it was given, and every lifecycle
    // action refuses it.
    expect(await subscriptionStatus(request, id)).toBe("EXPIRED");
    for (const [action, data] of [
      ["suspend", { reason: "No" }],
      ["activate", {}],
      ["cancel", { reason: "No" }],
    ] as const) {
      const res = await request.post(
        `${MOCK}/v1/billing/subscriptions/${id}/${action}`,
        { headers: await authed(request), data },
      );
      expect(res.status(), action).toBe(422);
    }

    await page.goto("/dashboard/webhooks");
    await expect(
      page
        .getByRole("row", { name: /Inspect BILLING\.SUBSCRIPTION\.EXPIRED/ })
        .first(),
    ).toBeVisible();
  });
});

/**
 * Serial, like cassette.spec.ts: these tests drive ONE seeded subscriber
 * (Sarah's row) through suspend → reactivate and renew → fail-payment →
 * reactivate, so each leaves the status the next one asserts on. That
 * ordering used to rest on the global `workers: 1` alone, which orders tests
 * but does not stop a broken one from handing the rest a SUSPENDED row and
 * turning one failure into four. Serial mode skips the remainder instead,
 * and retries the group from the top.
 */
test.describe("Subscriptions page actions", () => {
  test.describe.configure({ mode: "serial" });

  const SARAH_ROW = `tr[id="${SAMPLE_SUBSCRIBERS.chen}"]`;

  /** Every column header's unrounded width, left to right. */
  const headerWidths = (page: Page) =>
    page
      .getByRole("columnheader")
      .evaluateAll((headers) =>
        headers.map((header) => header.getBoundingClientRect().width),
      );

  test("suspend and reactivate a seeded subscriber from the table", async ({
    page,
  }) => {
    await page.goto("/dashboard/subscriptions");
    const row = page.locator(SARAH_ROW);
    await expect(row).toBeVisible();
    await expect(row.getByText("ACTIVE", { exact: true })).toBeVisible();

    await row.getByRole("button", { name: "Suspend" }).click();
    await expect(row.getByText("SUSPENDED", { exact: true })).toBeVisible();

    await row.getByRole("button", { name: "Reactivate" }).click();
    await expect(row.getByText("ACTIVE", { exact: true })).toBeVisible();
  });

  test("the simulations sit behind a real menu: arrows move, Escape returns focus", async ({
    page,
  }) => {
    await page.goto("/dashboard/subscriptions");
    const row = page.locator(SARAH_ROW);
    const trigger = row.getByRole("button", { name: "Simulate", exact: true });

    await expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    // Collapsed, the row shows only what a real PayPal account can do.
    await expect(row.getByRole("button", { name: "Renew now" })).toHaveCount(0);

    // Opening the menu must not move the table (#966): it used to open
    // inline, grow the row from 90px to 223px and re-flow every column.
    const layout = () =>
      row.evaluate((tr) => ({
        height: Math.round(tr.getBoundingClientRect().height),
        columns: [...(tr.closest("table")?.querySelectorAll("th") ?? [])].map(
          (th) => Math.round(th.getBoundingClientRect().width),
        ),
      }));
    const closed = await layout();

    const menu = await openSimulateMenu(row);
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(await layout()).toEqual(closed);

    // And it sits where place() put it, against the viewport, with every
    // item reachable: an ancestor that gained a transform, filter or
    // `contain` would become the panel's containing block and clip it inside
    // the table's horizontal scroller, and only these checks would notice.
    // Measured once `overlay-enter`'s 4px slide has finished.
    expect(
      await menu.evaluate(async (m) => {
        const panel = m.parentElement;
        if (!panel) return "no panel";
        await Promise.all(panel.getAnimations().map((a) => a.finished));
        const r = panel.getBoundingClientRect();
        const { left, top, bottom } = panel.style;
        return {
          left: Math.abs(r.left - parseFloat(left)) < 1,
          vertical: top
            ? Math.abs(r.top - parseFloat(top)) < 1
            : Math.abs(innerHeight - r.bottom - parseFloat(bottom)) < 1,
          reachable: [...m.querySelectorAll('[role="menuitem"]')].every(
            (item) => {
              const b = item.getBoundingClientRect();
              const hit = document.elementFromPoint(
                b.left + b.width / 2,
                b.top + b.height / 2,
              );
              return hit !== null && item.contains(hit);
            },
          ),
        };
      }),
    ).toEqual({ left: true, vertical: true, reachable: true });

    const items = menu.getByRole("menuitem");
    const names = [
      "Renew now",
      "Advance to date…",
      "Fail payment",
      "Refund last payment",
      "Reverse last payment",
      "Expire term",
    ];
    await expect(items).toHaveCount(names.length);
    for (const [i, name] of names.entries()) {
      await expect(items.nth(i)).toHaveAccessibleName(name);
    }
    // What each one fires is on screen and announced, not in a hover title.
    await expect(items.nth(0)).toHaveAccessibleDescription(
      /PAYMENT\.SALE\.COMPLETED/,
    );
    await expect(items.nth(5)).toHaveAccessibleDescription(
      /BILLING\.SUBSCRIPTION\.EXPIRED/,
    );

    // Opening hands focus to the menu, and the arrows walk it — including
    // the wrap that makes the last item one key away from the first.
    await expect(items.nth(0)).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(items.nth(1)).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(items.nth(0)).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(items.nth(5)).toBeFocused();

    // Escape closes it and puts focus back where the keyboard user left it.
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveAttribute("aria-expanded", "false");

    // Only the simulations moved: the real lifecycle stays on the row.
    await expect(row.getByRole("button", { name: "Suspend" })).toBeVisible();
    await expect(
      row.getByRole("button", { name: "Change plan" }),
    ).toBeVisible();
    await expect(
      row.getByRole("button", { name: "Cancel subscription" }),
    ).toBeVisible();

    // The panel floats over the page, so it must not outlive its trigger:
    // scrolling the row out of sight closes it and returns focus (#966).
    // Scrolled by however far takes the trigger past an edge of the
    // scroller, in whichever direction has the room, so the precondition
    // does not depend on where the viewport left the row.
    await page.keyboard.press("ArrowUp");
    await expect(items.nth(5)).toBeFocused();
    expect(
      await trigger.evaluate((button) => {
        const main = document.getElementById("main");
        const scroller =
          main && main.scrollHeight > main.clientHeight
            ? main
            : document.scrollingElement;
        if (!scroller) return "no scroller";
        const view =
          scroller === document.scrollingElement
            ? { top: 0, bottom: innerHeight }
            : scroller.getBoundingClientRect();
        const r = button.getBoundingClientRect();
        const down = Math.ceil(r.bottom - view.top) + 1;
        const up = Math.ceil(view.bottom - r.top) + 1;
        const roomDown =
          scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
        if (roomDown >= down) {
          scroller.scrollBy({ top: down, behavior: "instant" });
          return "scrolled";
        }
        if (scroller.scrollTop >= up) {
          scroller.scrollBy({ top: -up, behavior: "instant" });
          return "scrolled";
        }
        return `no room to scroll the trigger out of sight: needs ${down} down (has ${roomDown}) or ${up} up (has ${scroller.scrollTop})`;
      }),
    ).toBe("scrolled");
    await expect(menu).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });

  test("plan change announces its question and returns focus on Escape and Keep", async ({
    page,
    request,
  }) => {
    // A second subscriber, on a plan whose picker offers both "Pro Monthly"
    // and "Pro Monthly (14-day trial)": made before the page loads, so the
    // widths below are measured with its row already in the table.
    const enterpriseId = await approvedSubscription(request, {
      planId: SAMPLE_PLANS.enterpriseAnnual,
      email: "plan-echo@test.example.com",
    });
    await page.goto("/dashboard/subscriptions");
    const row = page.locator(SARAH_ROW);
    const changePlan = row.getByRole("button", { name: "Change plan" });
    await expect(
      page.getByRole("columnheader", { name: "Plan", exact: true }),
    ).toBeVisible();
    // Exact widths, as for the cancel question below: the hidden row buttons
    // keep asking the table for the same widths while the picker is open,
    // so no column moves by any amount. The picker used to replace them
    // with a row that could not wrap, which more than doubled the Actions
    // column and pushed the table past its container (#1115).
    const columnWidths = await headerWidths(page);

    await changePlan.focus();
    await page.keyboard.press("Enter");

    const select = row.getByRole("combobox", { name: "Choose a new plan." });
    await expect(select).toBeFocused();
    expect(await headerWidths(page)).toEqual(columnWidths);
    const question = row.getByText("Choose a new plan.", { exact: true });
    const questionId = await question.getAttribute("id");
    const selectId = await select.getAttribute("id");
    expect(questionId).toBeTruthy();
    expect(selectId).toBeTruthy();
    await expect(question).toHaveAttribute("for", selectId ?? "");
    const keep = row.getByRole("button", { name: "Keep" });
    const requestChange = row.getByRole("button", { name: "Request change" });
    await expect(keep).toHaveAttribute("aria-describedby", questionId ?? "");
    await expect(requestChange).toHaveAttribute(
      "aria-describedby",
      questionId ?? "",
    );
    // The row's own buttons stay in the DOM under the picker, so prove they
    // are out of the accessibility tree and the tab order: Tab walks the
    // select, Keep and Request change in that order, and Shift+Tab from the
    // select leaves the Actions cell instead of landing on one of them.
    await expect(changePlan).toHaveCount(0);
    await page.keyboard.press("Tab");
    await expect(keep).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(requestChange).toBeFocused();
    await select.focus();
    await page.keyboard.press("Shift+Tab");
    await expect(select).not.toBeFocused();
    await expect(row.locator("td").last().locator(":focus")).toHaveCount(0);
    await select.focus();

    await page.keyboard.press("Escape");
    await expect(changePlan).toBeFocused();

    await page.keyboard.press("Enter");
    await expect(select).toBeFocused();
    await keep.click();
    await expect(changePlan).toBeFocused();

    // At the column's minimum the closed select shows about eight
    // characters, and these two plans both read "Pro Month", so the choice
    // is echoed under it in full (#1118). The price is not in the option, so
    // the echo is also the select's description, read with its value.
    const enterpriseRow = page.locator(`tr[id="${enterpriseId}"]`);
    await enterpriseRow.getByRole("button", { name: "Change plan" }).click();
    const enterpriseSelect = enterpriseRow.getByRole("combobox", {
      name: "Choose a new plan.",
    });
    await expect(enterpriseSelect).toBeFocused();
    for (const name of [
      SAMPLE_PLAN_NAMES.proMonthly,
      SAMPLE_PLAN_NAMES.proMonthlyTrial,
    ]) {
      await enterpriseSelect.selectOption({ label: name });
      await expect(
        enterpriseRow.getByText(`${name}, $29.00`, { exact: true }),
      ).toBeVisible();
      await expect(enterpriseSelect).toHaveAccessibleDescription(
        `${name}, $29.00`,
      );
    }
    expect(await headerWidths(page)).toEqual(columnWidths);
    await enterpriseRow.getByRole("button", { name: "Keep" }).click();
  });

  test("time-travel: renew advances the billing date, fail-payment suspends", async ({
    page,
  }) => {
    await page.goto("/dashboard/subscriptions");
    const row = page.locator(SARAH_ROW);
    const billingCell = row.locator("td").nth(5);
    const before = await billingCell.innerText();
    // The polite live region: successes land here, and the copy has to name
    // the webhook that fired, which is the whole reason the button exists.
    const announced = page.getByRole("status", { name: "Action updates" });

    await simulate(row, "Renew now");
    await expect(billingCell).not.toHaveText(before);
    await expect(row.getByText("ACTIVE", { exact: true })).toBeVisible();
    await expect(announced).toContainText("Renewal fired");
    await expect(announced).toContainText("PAYMENT.SALE.COMPLETED sent");
    await expect(announced).toContainText("next billing");
    // Naming PAYMENT.SALE.COMPLETED and not offering the click was the gap:
    // the payload only exists in the feed.
    await expect(
      announced.getByRole("link", { name: "View the webhook feed" }),
    ).toHaveAttribute("href", "/dashboard/webhooks");

    await simulate(row, "Fail payment");
    await expect(row.getByText("SUSPENDED", { exact: true })).toBeVisible();
    // Two events in delivery order — the sequence being simulated.
    await expect(announced).toContainText(
      "BILLING.SUBSCRIPTION.PAYMENT.FAILED → BILLING.SUBSCRIPTION.SUSPENDED",
    );

    // Hand the row back ACTIVE — the state the rest of this serial group
    // starts from, and the seed's own.
    await row.getByRole("button", { name: "Reactivate" }).click();
    await expect(row.getByText("ACTIVE", { exact: true })).toBeVisible();
  });

  test("a failed action is alerted and Escape dismisses it", async ({
    page,
    request,
  }) => {
    // The stale button is the point, so the page must not hear about the
    // cancel. It would: the cancel records a webhook, the header's SSE
    // listener turns that into router.refresh() 300ms later, and the refresh
    // re-renders the row CANCELLED with no Simulate menu at all. That is the
    // right product behavior (a terminal row offers nothing PayPal would
    // refuse), and it is what detached Renew now mid-click in 3 of 25 runs
    // (#1092). Cutting the stream is the only thing that keeps this page
    // stale: the refusal below revalidates nothing, and no other client
    // code refreshes a row on its own.
    // Matched by path, not by glob: the stream URL may carry a query (#1067),
    // and a glob is anchored at the end, so it would silently stop matching.
    await page.route(
      (url) => url.pathname === "/api/paypal-emulator/stream",
      (route) => route.abort(),
    );

    const id = await approvedSubscription(request, {
      email: "lifecycle@test.example.com",
    });
    await page.goto("/dashboard/subscriptions");
    const row = page.locator(`tr[id="${id}"]`);
    await expect(row).toBeVisible();

    // Cancel behind the page's back, so the still-rendered Renew button now
    // points at a subscription the server refuses to bill. Nothing about the
    // row says so — the announcement is the only feedback there is.
    const cancel = await request.post(
      `${MOCK}/v1/billing/subscriptions/${id}/cancel`,
      {
        headers: await authed(request),
        data: { reason: "Customer cancelled" },
      },
    );
    expect(cancel.status()).toBe(204);

    // One click: `simulate` already retries the pre-hydration open, and a
    // menu that opened is a hydrated one, so Renew now lands the first time.
    const alerted = page.getByRole("alert", { name: "Action errors" });
    await simulate(row, "Renew now");
    await expect(alerted).toContainText("Only ACTIVE subscriptions bill");
    // Still stale, so the alert really is the only feedback: nothing
    // re-rendered the row behind the click.
    await expect(row.getByText("ACTIVE", { exact: true })).toBeVisible();

    // Errors persist until dismissed: Escape from the toast's own button.
    const dismiss = alerted.getByRole("button", {
      name: "Dismiss notification",
    });
    await dismiss.focus();
    await page.keyboard.press("Escape");
    await expect(alerted).not.toContainText("Only ACTIVE subscriptions bill");
    await expect(dismiss).toHaveCount(0);
  });

  /** The subscription's next billing day (yyyy-mm-dd), as the API reports it. */
  async function nextBillingDay(
    request: APIRequestContext,
    id: string,
  ): Promise<string> {
    const res = await request.get(`${MOCK}/v1/billing/subscriptions/${id}`, {
      headers: await authed(request),
    });
    expect(res.status()).toBe(200);
    const body = (await res.json()) as {
      billing_info?: { next_billing_time?: string };
    };
    const next = body.billing_info?.next_billing_time;
    expect(next).toBeTruthy();
    return new Date(next ?? "").toISOString().slice(0, 10);
  }

  /** `day` (yyyy-mm-dd) moved `days` calendar days, in UTC. */
  function addDays(day: string, days: number): string {
    const at = new Date(`${day}T00:00:00Z`);
    at.setUTCDate(at.getUTCDate() + days);
    return at.toISOString().slice(0, 10);
  }

  /** How the Next billing cell writes a day: the page's own formatter. */
  const billingCellText = (day: string) => fmtDate(`${day}T00:00:00Z`);

  test("Advance to date… bills every weekly cycle due by the date, each sale dated its cycle", async ({
    page,
    request,
  }) => {
    // A WEEKLY subscriber makes the arithmetic exact: 20 days after the next
    // billing date holds three cycles, and the next one is 21 days on.
    const email = "advance-to-date@test.example.com";
    const id = await approvedSubscription(request, {
      planId: SAMPLE_PLANS.snackBoxWeekly,
      email,
    });
    const first = await nextBillingDay(request, id);
    const target = addDays(first, 20);
    const third = addDays(first, 14);

    await page.goto("/dashboard/subscriptions");
    const row = page.locator(`tr[id="${id}"]`);
    const billingCell = row.locator("td").nth(5);
    await expect(billingCell).toHaveText(billingCellText(first));

    await simulate(row, "Advance to date…");
    const input = row.getByLabel("Advance billing to");
    await expect(input).toBeFocused();
    // The picker starts on the first date anything bills by.
    await expect(input).toHaveValue(first);
    await expect(input).toHaveAttribute("min", first);
    await input.fill(target);
    await row.getByRole("button", { name: "Advance" }).click();

    const announced = page.getByRole("status", { name: "Action updates" });
    await expect(announced).toContainText(`3 renewals billed through ${third}`);
    await expect(announced).toContainText("PAYMENT.SALE.COMPLETED sent");
    await expect(billingCell).toContainText(
      billingCellText(addDays(first, 21)),
    );
    // The chip names the third cycle's date and says, in full, what it means.
    const chip = row.getByRole("button", { name: /^Simulated to / });
    await expect(chip).toHaveText(`Simulated to ${third}`);
    await expect(chip).toHaveAccessibleName(
      new RegExp(
        `^Simulated to ${third}\\. Billing for this subscription has been simulated up to ${third}\\. Real date: \\d{4}-\\d{2}-\\d{2}\\.$`,
      ),
    );

    // Every sale is dated the cycle it billed, so the transaction list over
    // the advanced window finds all three.
    const transactions = await request.get(
      `${MOCK}/v1/billing/subscriptions/${id}/transactions?start_time=${first}T00:00:00Z&end_time=${target}T23:59:59Z`,
      { headers: await authed(request) },
    );
    expect(transactions.status()).toBe(200);
    const listed = (await transactions.json()) as {
      transactions: Array<{ time: string }>;
    };
    expect(listed.transactions.map((t) => t.time.slice(0, 10))).toEqual([
      first,
      addDays(first, 7),
      third,
    ]);

    // And the customer's timeline names the same dates.
    await page.goto(`/dashboard/customers/${encodeURIComponent(email)}`);
    for (const day of [first, addDays(first, 7), third]) {
      await expect(page.getByText(new RegExp(`Billed ${day}`))).toBeVisible();
    }
  });

  test("Advance to date… by keyboard: Escape bills nothing, Advance bills, the table never moves", async ({
    page,
    request,
  }) => {
    const id = await approvedSubscription(request, {
      planId: SAMPLE_PLANS.snackBoxWeekly,
      email: "advance-keyboard@test.example.com",
    });
    const first = await nextBillingDay(request, id);

    await page.goto("/dashboard/subscriptions");
    const row = page.locator(`tr[id="${id}"]`);
    const trigger = row.getByRole("button", { name: "Simulate", exact: true });
    const menu = row.getByRole("menu", { name: "Simulate" });
    const advanceItem = menu.getByRole("menuitem", {
      name: "Advance to date…",
    });
    const input = row.getByLabel("Advance billing to");
    const billingCell = row.locator("td").nth(5);
    await expect(
      page.getByRole("columnheader", { name: "Plan", exact: true }),
    ).toBeVisible();
    await expect(billingCell).toHaveText(billingCellText(first));
    // Exact widths, as for the cancel question and the plan picker: the
    // hidden row buttons keep asking for the same widths while the picker
    // shares their cell.
    const columnWidths = await headerWidths(page);

    // Down from the trigger opens the menu on its first item; a press that
    // lands before hydration opens nothing, so it is retried until it does.
    await expect(async () => {
      await trigger.focus();
      await page.keyboard.press("ArrowDown");
      await expect(menu).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    await page.keyboard.press("ArrowDown");
    await expect(advanceItem).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(input).toBeFocused();
    expect(await headerWidths(page)).toEqual(columnWidths);

    await page.keyboard.press("Escape");
    await expect(input).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(billingCell).toHaveText(billingCellText(first));
    await expect(
      row.getByRole("button", { name: /^Simulated to / }),
    ).toHaveCount(0);

    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await expect(advanceItem).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(input).toBeFocused();
    await input.fill(addDays(first, 6));
    // Tab walks out of the date's own fields (Chromium tabs through month,
    // day and year) to Keep, then Advance: the picker's buttons are next in
    // the tab order and nothing hidden under it is.
    const keep = row.getByRole("button", { name: "Keep" });
    const advance = row.getByRole("button", { name: "Advance" });
    const focused = (target: typeof keep) =>
      target.evaluate((el) => el === document.activeElement);
    for (let presses = 0; presses < 4 && !(await focused(keep)); presses++) {
      await page.keyboard.press("Tab");
    }
    await expect(keep).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(advance).toBeFocused();
    expect(await headerWidths(page)).toEqual(columnWidths);
    await page.keyboard.press("Enter");

    await expect(billingCell).toContainText(billingCellText(addDays(first, 7)));
    await expect(trigger).toBeFocused();
    await expect(row.getByText("ACTIVE", { exact: true })).toBeVisible();
  });

  test("cancel announces its question, restores focus, and ends on the result", async ({
    page,
  }) => {
    await page.goto("/dashboard/subscriptions");
    const row = page.locator(SARAH_ROW);
    const cancel = row.getByRole("button", {
      name: "Cancel subscription",
      exact: true,
    });
    await expect(
      page.getByRole("columnheader", { name: "Plan", exact: true }),
    ).toBeVisible();
    // Exact widths, not rounded: the hidden row buttons keep asking the
    // table for the same widths while the question is open, so nothing
    // moves by any amount. Rounding hid a 0.03px shift until a full run's
    // rows put the Actions header on a .5 boundary (#1111).
    const columnWidths = await headerWidths(page);

    // First attempt backs out
    await cancel.focus();
    await page.keyboard.press("Enter");

    const keep = row.getByRole("button", { name: "Keep" });
    await expect(keep).toBeFocused();
    const questionId = await keep.getAttribute("aria-describedby");
    expect(questionId).toBeTruthy();
    await expect(row.locator(`[id="${questionId}"]`)).toHaveText(
      "Cancel this subscription? It cannot be undone.",
    );
    await expect(
      row.getByRole("button", { name: "Yes, cancel" }),
    ).toHaveAttribute("aria-describedby", questionId ?? "");
    expect(await headerWidths(page)).toEqual(columnWidths);
    // The row's own buttons are still in the DOM under the question, so
    // prove they are out of the accessibility tree and the tab order (axe
    // covers this state in e2e/a11y.spec.ts): Shift+Tab from Keep leaves the
    // Actions cell instead of landing on one of them.
    await expect(cancel).toHaveCount(0);
    await page.keyboard.press("Shift+Tab");
    await expect(keep).not.toBeFocused();
    await expect(row.locator("td").last().locator(":focus")).toHaveCount(0);
    await keep.focus();

    await page.keyboard.press("Escape");
    await expect(cancel).toBeFocused();

    await page.keyboard.press("Enter");
    await keep.click();
    await expect(cancel).toBeFocused();
    await expect(row.getByText("ACTIVE", { exact: true })).toBeVisible();

    // Confirmed cancel goes through and the row turns terminal
    await page.keyboard.press("Enter");
    await row.getByRole("button", { name: "Yes, cancel" }).click();
    await expect(row.getByText("CANCELLED", { exact: true })).toBeVisible();
    const result = row.getByText("cancelled", { exact: true });
    await expect(result).toBeVisible();
    await expect(result).toBeFocused();
  });

  test("an APPROVAL_PENDING subscriber can be approved from the row", async ({
    page,
    request,
  }) => {
    // Created but NOT approved: the row's Approve button stands in for the
    // buyer, which is the only way to activate a subscription offline
    // without opening the interstitial.
    const { id } = await createSubscription(request, {
      email: "row-approve@test.example.com",
    });

    await page.goto("/dashboard/subscriptions");
    const row = page.locator(`tr[id="${id}"]`);
    await expect(
      row.getByText("APPROVAL_PENDING", { exact: true }),
    ).toBeVisible();

    await row.getByRole("button", { name: "Approve", exact: true }).click();

    await expect(row.getByText("ACTIVE", { exact: true })).toBeVisible();
    // It fires the same event a real buyer approval does, and says so.
    const announced = page.getByRole("status", { name: "Action updates" });
    await expect(announced).toContainText("Buyer approval simulated");
    await expect(announced).toContainText(
      "BILLING.SUBSCRIPTION.ACTIVATED sent",
    );
    expect(await subscriptionStatus(request, id)).toBe("ACTIVE");
  });

  test("an APPROVED row offers Start billing — and only the actions APPROVED allows", async ({
    page,
    request,
  }) => {
    const id = await futureDatedSubscription(
      request,
      "row-approved@test.example.com",
    );

    await page.goto("/dashboard/subscriptions");
    const row = page.locator(`tr[id="${id}"]`);
    await expect(row.getByText("APPROVED", { exact: true })).toBeVisible();

    // Status-correct availability: nothing to suspend or reactivate yet, no
    // revise (that needs ACTIVE), but cancelling an approved subscription is
    // something a merchant really can do.
    await expect(row.getByRole("button", { name: "Suspend" })).toHaveCount(0);
    await expect(row.getByRole("button", { name: "Reactivate" })).toHaveCount(
      0,
    );
    await expect(row.getByRole("button", { name: "Change plan" })).toHaveCount(
      0,
    );
    await expect(
      row.getByRole("button", { name: "Cancel subscription", exact: true }),
    ).toBeVisible();

    // Reaching the start date is PayPal's clock, so it is the row's job.
    await row.getByRole("button", { name: "Start billing" }).click();
    await expect(row.getByText("ACTIVE", { exact: true })).toBeVisible();
    const announced = page.getByRole("status", { name: "Action updates" });
    await expect(announced).toContainText("Billing started");
    await expect(announced).toContainText(
      "BILLING.SUBSCRIPTION.ACTIVATED sent",
    );
    expect(await subscriptionStatus(request, id)).toBe("ACTIVE");
  });

  test("Expire term ends the subscription and leaves nothing to act on", async ({
    page,
    request,
  }) => {
    const id = await approvedSubscription(request, {
      email: "lifecycle@test.example.com",
    });
    await page.goto("/dashboard/subscriptions");
    const row = page.locator(`tr[id="${id}"]`);
    await expect(row.getByText("ACTIVE", { exact: true })).toBeVisible();

    await simulate(row, "Expire term");
    // Terminal, like Cancel subscription, so it asks first (#975): Keep
    // takes focus and backs out with nothing sent.
    await expect(
      row.getByText(
        "Expire the term? The subscription ends and cannot be reactivated.",
      ),
    ).toBeVisible();
    await expect(row.getByRole("button", { name: "Keep" })).toBeFocused();
    await row.getByRole("button", { name: "Keep" }).click();
    await expect(row.getByRole("button", { name: /Simulate/ })).toBeFocused();
    expect(await subscriptionStatus(request, id)).toBe("ACTIVE");

    await simulate(row, "Expire term");
    await row.getByRole("button", { name: "Yes, expire" }).click();
    await expect(row.getByText("EXPIRED", { exact: true })).toBeVisible();
    const announced = page.getByRole("status", { name: "Action updates" });
    await expect(announced).toContainText("Term expired");
    await expect(announced).toContainText("BILLING.SUBSCRIPTION.EXPIRED sent");

    // EXPIRED is terminal: the row states it instead of offering a button
    // PayPal would refuse.
    await expect(row.getByText("expired", { exact: true })).toBeVisible();
    for (const name of [
      "Suspend",
      "Reactivate",
      "Cancel subscription",
      "Simulate",
    ]) {
      await expect(row.getByRole("button", { name }), name).toHaveCount(0);
    }
    expect(await subscriptionStatus(request, id)).toBe("EXPIRED");
  });

  test("a live refresh that ends the row moves focus from its menu to its status (#1096)", async ({
    page,
    request,
  }) => {
    const id = await approvedSubscription(request, {
      email: "live-cancel@test.example.com",
    });
    await page.goto("/dashboard/subscriptions");
    const row = page.locator(`tr[id="${id}"]`);
    await expect(row.getByText("ACTIVE", { exact: true })).toBeVisible();

    // The menu opened from the keyboard, with an item holding focus: the
    // place a keyboard or screen-reader user is when the row changes under
    // them. Retried for the same reason openSimulateMenu retries its click,
    // a key pressed before hydration does nothing.
    const trigger = row.getByRole("button", { name: "Simulate", exact: true });
    const menu = row.getByRole("menu", { name: "Simulate" });
    await expect(async () => {
      await trigger.focus();
      await page.keyboard.press("ArrowDown");
      await expect(menu).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    await expect(
      menu.getByRole("menuitem", { name: "Renew now", exact: true }),
    ).toBeFocused();

    // Cancelled from somewhere else: the emulator's own endpoint, so the
    // only thing that tells this page is the header's live refresh.
    const cancel = await request.post(
      `${MOCK}/v1/billing/subscriptions/${id}/cancel`,
      {
        headers: await authed(request),
        data: { reason: "Cancelled in another tab" },
      },
    );
    expect(cancel.status()).toBe(204);

    await expect(row.getByText("CANCELLED", { exact: true })).toBeVisible();
    await expect(menu).toHaveCount(0);
    // Focus stays in the row, on the status the row now states, rather
    // than falling to the body with the menu that held it.
    const status = row.getByText("cancelled", { exact: true });
    await expect(status).toBeFocused();
    // And the next Tab carries on from the row, not from the top of the
    // page: what it reaches comes after the row in the document.
    await page.keyboard.press("Tab");
    expect(
      await row.evaluate((tr) => {
        const next = document.activeElement;
        if (!next || next === document.body) return "body";
        return tr.compareDocumentPosition(next) &
          Node.DOCUMENT_POSITION_FOLLOWING
          ? "after the row"
          : "before the row";
      }),
    ).toBe("after the row");
    // Workaround for an axe-core defect (#669, #730): by this point the
    // serial group has added enough rows that the table's horizontal
    // scroller, a scroll region inside the scrolling <main>, has its
    // midpoint past the fold at 1280 by 720, and color-contrast throws on the
    // first header instead of checking the page. Upstream and the
    // measurement are on fitToViewport.
    await fitToViewport(page, page.locator("main"));
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/subscriptions after a live cancel",
    );
  });
});

test.describe("Outstanding balance, transactions and PATCH", () => {
  /** The window both required parameters need; wide enough for any test. */
  const WINDOW =
    "start_time=2020-01-01T00:00:00Z&end_time=2099-12-31T23:59:59Z";

  test("a failed cycle leaves a balance the capture endpoint collects", async ({
    request,
    page,
  }) => {
    const id = await approvedSubscription(request, {
      email: "dunning@test.example.com",
    });

    // Fail payment is the only thing that creates an outstanding balance —
    // PayPal carries what it could not collect, and the row says so.
    await page.goto("/dashboard/subscriptions");
    const row = page.locator(`tr[id="${id}"]`);
    await expect(row).toBeVisible();
    await simulate(row, "Fail payment");
    const outstanding = row.getByRole("button", { name: /outstanding/ });
    await expect(outstanding).toBeVisible();
    await focusByTab(page, outstanding);
    await expect(outstanding).toBeFocused();
    await expect(outstanding).toHaveAttribute("aria-expanded", "true");

    const owed = await request.get(`${MOCK}/v1/billing/subscriptions/${id}`, {
      headers: await authed(request),
    });
    const billing = (
      (await owed.json()) as {
        billing_info: { outstanding_balance: { value: string } };
      }
    ).billing_info;
    expect(Number(billing.outstanding_balance.value)).toBeGreaterThan(0);

    // Collecting it is a 202 with no body, and the money arrives as a sale.
    const capture = await request.post(
      `${MOCK}/v1/billing/subscriptions/${id}/capture`,
      {
        headers: await authed(request),
        data: {
          note: "Balance collected after the buyer fixed their card",
          capture_type: "OUTSTANDING_BALANCE",
          amount: billing.outstanding_balance,
        },
      },
    );
    expect(capture.status()).toBe(202);

    const listed = await request.get(
      `${MOCK}/v1/billing/subscriptions/${id}/transactions?${WINDOW}`,
      { headers: await authed(request) },
    );
    expect(listed.status()).toBe(200);
    const history = (await listed.json()) as {
      total_items: number;
      transactions: Array<{ status: string; amount_with_breakdown: unknown }>;
    };
    expect(history.total_items).toBe(1);
    expect(at(history.transactions, 0).status).toBe("COMPLETED");
    expect(at(history.transactions, 0).amount_with_breakdown).toBeTruthy();

    // Nothing left owed, so a second capture is refused the way PayPal does.
    const again = await request.post(
      `${MOCK}/v1/billing/subscriptions/${id}/capture`,
      {
        headers: await authed(request),
        data: {
          note: "Nothing left to collect",
          capture_type: "OUTSTANDING_BALANCE",
          amount: billing.outstanding_balance,
        },
      },
    );
    expect(again.status()).toBe(422);
    const refused = (await again.json()) as {
      details: Array<{ issue: string }>;
    };
    expect(at(refused.details, 0).issue).toBe("ZERO_OUTSTANDING_BALANCE");
  });

  test("the transaction list needs its window, and 404s an unknown subscription", async ({
    request,
  }) => {
    const id = await approvedSubscription(request, {
      email: "history@test.example.com",
    });
    const noWindow = await request.get(
      `${MOCK}/v1/billing/subscriptions/${id}/transactions`,
      { headers: await authed(request) },
    );
    expect(noWindow.status()).toBe(400);
    const missing = (await noWindow.json()) as {
      details: Array<{ field: string; issue: string }>;
    };
    expect(missing.details.map((d) => d.field)).toEqual([
      "start_time",
      "end_time",
    ]);

    const ghost = await request.get(
      `${MOCK}/v1/billing/subscriptions/I-NOPE/transactions?${WINDOW}`,
      { headers: await authed(request) },
    );
    expect(ghost.status()).toBe(404);
  });

  test("PATCH overrides quantity, shipping, custom_id and the address", async ({
    request,
  }) => {
    const id = await approvedSubscription(request, {
      email: "patch@test.example.com",
    });
    const patch = await request.patch(
      `${MOCK}/v1/billing/subscriptions/${id}`,
      {
        headers: await authed(request),
        data: [
          { op: "replace", path: "/quantity", value: "2" },
          { op: "add", path: "/custom_id", value: "TEAM-42" },
          {
            op: "add",
            path: "/shipping_amount",
            value: { currency_code: "USD", value: "4.50" },
          },
          {
            op: "add",
            path: "/subscriber/shipping_address",
            value: {
              name: { full_name: "Test Subscriber" },
              address: {
                address_line_1: "1 PayPal Emulator Way",
                country_code: "GB",
              },
            },
          },
        ],
      },
    );
    expect(patch.status()).toBe(204);

    const read = await request.get(`${MOCK}/v1/billing/subscriptions/${id}`, {
      headers: await authed(request),
    });
    const patched = (await read.json()) as {
      quantity: string;
      custom_id: string;
      shipping_amount: { value: string };
      subscriber: { shipping_address?: { address: { country_code: string } } };
    };
    expect(patched.quantity).toBe("2");
    expect(patched.custom_id).toBe("TEAM-42");
    expect(patched.shipping_amount.value).toBe("4.50");
    expect(patched.subscriber.shipping_address?.address.country_code).toBe(
      "GB",
    );

    // A path PayPal does not patch is refused, not quietly accepted.
    const refused = await request.patch(
      `${MOCK}/v1/billing/subscriptions/${id}`,
      {
        headers: await authed(request),
        data: [{ op: "replace", path: "/plan_id", value: "P-OTHER" }],
      },
    );
    expect(refused.status()).toBe(422);
  });

  test("refunding and reversing the last renewal from the row", async ({
    request,
    page,
  }) => {
    const id = await approvedSubscription(request, {
      email: "refund-row@test.example.com",
    });

    await page.goto("/dashboard/subscriptions");
    const row = page.locator(`tr[id="${id}"]`);
    await expect(row).toBeVisible();
    // A menu item only starts its Server Action, and the click can return
    // before the request does. The success toast is raised after the action
    // has recorded its webhook, so the steps below wait for it before
    // leaving the page: a goto that wins the race abandons the request and
    // the event never happens (#1094).
    const announced = page.getByRole("status", { name: "Action updates" });

    // A refund needs a payment to refund: nothing has been billed yet.
    await simulate(row, "Refund last payment");
    await expect(page.getByText(/no recorded payment yet/)).toBeVisible();

    await simulate(row, "Renew now");
    await simulate(row, "Refund last payment");
    await expect(announced).toContainText("PAYMENT.SALE.REFUNDED sent");
    await page.goto("/dashboard/webhooks");
    await expect(
      page
        .getByRole("row", { name: /Inspect PAYMENT\.SALE\.REFUNDED/ })
        .first(),
    ).toBeVisible();

    // The refunded cycle reads REFUNDED in the transaction list, and the
    // next renewal can then be reversed on its own.
    const listed = await request.get(
      `${MOCK}/v1/billing/subscriptions/${id}/transactions?${WINDOW}`,
      { headers: await authed(request) },
    );
    const history = (await listed.json()) as {
      transactions: Array<{ status: string }>;
    };
    expect(history.transactions.map((t) => t.status)).toEqual(["REFUNDED"]);

    await page.goto("/dashboard/subscriptions");
    const again = page.locator(`tr[id="${id}"]`);
    await simulate(again, "Renew now");
    await simulate(again, "Reverse last payment");
    await expect(announced).toContainText("PAYMENT.SALE.REVERSED sent");
    await page.goto("/dashboard/webhooks");
    await expect(
      page
        .getByRole("row", { name: /Inspect PAYMENT\.SALE\.REVERSED/ })
        .first(),
    ).toBeVisible();
  });
});

/**
 * The list pages (#530). It used to render the newest 100 and stop, with a
 * footer that said "100 of 150" and no way to reach the other 50.
 *
 * The rows are written straight to this server's database, the way
 * e2e/proxy-log.spec.ts seeds its collision, rather than created through
 * the emulator: every create fires a webhook, and a hundred of those would
 * push the seeded events off the first page of the feed that
 * e2e/webhooks.spec.ts reads. They are dated in 2001, older than every row
 * the suite makes, so they fill the list from the bottom and no other
 * spec's subscriber moves to page 2.
 *
 * Removed in afterEach rather than a `finally`: a timeout abandons the body
 * mid-await, and 100-odd rows left behind would page the list for every
 * later spec.
 */
test.describe("Subscribers list paging", () => {
  const DB = `file:${E2E_DATA_DIRS.offline}/offline.db`;
  const TOTAL = 150;
  const PAGE_SIZE = 100;
  const ID_PREFIX = "I-PAGER";
  /** Row `n` of the whole list, counted from the newest. */
  const rowId = (n: number) => `${ID_PREFIX}${String(n).padStart(5, "0")}`;
  const rowEmail = (n: number) => `row-${n}@pager.example.com`;

  test.beforeEach(async () => {
    const db = createClient({ url: DB });
    try {
      const existing = Number(
        (await db.execute("SELECT COUNT(*) AS n FROM subscribers")).rows[0]?.n,
      );
      // Every row on page 2 has to be one of these, or "row 101" names
      // whatever the suite happened to create.
      expect(existing, "subscribers before seeding").toBeLessThanOrEqual(
        PAGE_SIZE,
      );
      const rows = [];
      for (let n = existing + 1; n <= TOTAL; n += 1) {
        rows.push({
          sql: `INSERT INTO subscribers (id, plan_id, plan_name, email, status,
                  next_billing_date, amount, currency, created_at)
                VALUES (?, ?, ?, ?, 'ACTIVE', '2026-10-01', 29, 'USD', ?)`,
          args: [
            rowId(n),
            SAMPLE_PLANS.proMonthly,
            SAMPLE_PLAN_NAMES.proMonthly,
            rowEmail(n),
            // One second apart, older as n grows, so newest-first order is
            // row order.
            new Date(Date.UTC(2001, 0, 1) - n * 1000).toISOString(),
          ],
        });
      }
      await db.batch(rows, "write");
    } finally {
      db.close();
    }
  });

  test.afterEach(async () => {
    const db = createClient({ url: DB });
    try {
      await db.execute({
        sql: "DELETE FROM subscribers WHERE id LIKE ?",
        args: [`${ID_PREFIX}%`],
      });
    } finally {
      db.close();
    }
  });

  test("walks to page 2 by keyboard and opens a row from it", async ({
    page,
  }) => {
    await page.goto("/dashboard/subscriptions");
    const pager = page.getByRole("navigation", {
      name: "subscribers pagination",
    });
    await expect(pager).toContainText("1 to 100 of 150 subscribers");

    // The pager is the last stop on the page, so the walk to it is backwards
    // from the end rather than forwards through 100 rows of actions.
    const next = pager.getByRole("link", { name: "Next", exact: true });
    for (let presses = 0; presses < 5; presses += 1) {
      if (await next.evaluate((node) => node === document.activeElement)) {
        break;
      }
      await page.keyboard.press("Shift+Tab");
    }
    await expect(next).toBeFocused();
    await page.keyboard.press("Enter");

    await waitForSoftNavigation(page, /\/dashboard\/subscriptions\?page=2$/);
    await expect(pager).toContainText("101 to 150 of 150 subscribers");
    // Announced, not just drawn: the live region is what a screen reader
    // hears after Next, because focus has nowhere left to go on the last page.
    const current = pager.getByText("Page 2 of 2");
    await expect(current).toHaveAttribute("aria-live", "polite");
    await expect(page.locator("tbody tr")).toHaveCount(TOTAL - PAGE_SIZE);
    await expect(page.locator(`tr[id="${rowId(101)}"]`)).toBeVisible();
    await expect(page.locator(`tr[id="${rowId(TOTAL)}"]`)).toBeVisible();
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/subscriptions?page=2",
    );

    const link = page
      .locator(`tr[id="${rowId(101)}"]`)
      .getByRole("link", { name: rowEmail(101) });
    await focusByTab(page, link);
    await page.keyboard.press("Enter");
    await waitForSoftNavigation(
      page,
      `/dashboard/customers/${encodeURIComponent(rowEmail(101))}`,
    );
  });

  test("a page past the end serves the last page, not an empty table", async ({
    page,
  }) => {
    await page.goto("/dashboard/subscriptions?page=99");
    const pager = page.getByRole("navigation", {
      name: "subscribers pagination",
    });
    await expect(pager).toContainText("101 to 150 of 150 subscribers");
    await expect(pager.getByText("Page 2 of 2")).toBeVisible();
    await expect(page.locator(`tr[id="${rowId(TOTAL)}"]`)).toBeVisible();
    await expect(page.getByText("No subscribers yet.")).toHaveCount(0);
  });

  // A link to one subscriber used to open the list page that held its row
  // (#586); every link now opens the subscription's own page (#1218),
  // whichever page of the list the row is on.
  test("a customer's subscription links open the subscription's page", async ({
    page,
  }) => {
    await page.goto(
      `/dashboard/customers/${encodeURIComponent(rowEmail(101))}`,
    );
    const link = page.getByRole("link", { name: rowId(101) });
    await focusByTab(page, link);
    await page.keyboard.press("Enter");
    await waitForSoftNavigation(page, `/dashboard/subscriptions/${rowId(101)}`);
    await expect(
      page.getByRole("heading", { level: 1, name: rowId(101) }),
    ).toBeVisible();

    // The profile's timeline entry for the same subscription goes the same way.
    await page.goto(
      `/dashboard/customers/${encodeURIComponent(rowEmail(101))}`,
    );
    const entry = page.getByRole("link", { name: "Subscription active" });
    await focusByTab(page, entry);
    await page.keyboard.press("Enter");
    await waitForSoftNavigation(page, `/dashboard/subscriptions/${rowId(101)}`);
  });

  // Boundary: a subscriber nothing was delivered about and no call named.
  // These rows were written straight into the table, so both lists are empty
  // and each says so rather than showing a blank section.
  test("a row on page 2 opens a page whose empty sections say they are empty", async ({
    page,
  }) => {
    await page.goto("/dashboard/subscriptions?page=2");
    const row = page.locator(`tr[id="${rowId(101)}"]`);
    await expect(row).toHaveAttribute(
      "aria-label",
      `Open subscription ${rowId(101)}`,
    );
    // The plan cell is plain text, so a click on it is the row's.
    await row.getByText(SAMPLE_PLAN_NAMES.proMonthly).click();
    await waitForSoftNavigation(page, `/dashboard/subscriptions/${rowId(101)}`);

    await expect(
      page.getByText("No webhook deliveries name this subscription yet."),
    ).toBeVisible();
    await expect(
      page.getByText("No API calls recorded for this id."),
    ).toBeVisible();
    await expect(page.getByText("No payments yet.")).toBeVisible();
  });

  // The address these links used before (#586) still lands, now on the
  // object page. A 307 that goto follows, so the URL is waited for (#930).
  test("a ?subscription= link opened as a document lands on the subscription's page", async ({
    page,
  }) => {
    await page.goto(`/dashboard/subscriptions?subscription=${rowId(TOTAL)}`);
    await page.waitForURL(`/dashboard/subscriptions/${rowId(TOTAL)}`);
    await expect(
      page.getByRole("heading", { level: 1, name: rowId(TOTAL) }),
    ).toBeVisible();
  });

  // Next hands a repeated parameter over as an array (found in review):
  // firstParam keeps the first.
  test("a repeated subscription parameter opens the first one's page", async ({
    page,
  }) => {
    await page.goto(
      `/dashboard/subscriptions?subscription=${rowId(TOTAL)}&subscription=${rowId(101)}`,
    );
    await page.waitForURL(`/dashboard/subscriptions/${rowId(TOTAL)}`);
  });
});

test.describe("One subscription's page (#1218)", () => {
  const timeline = (page: Page) =>
    page.locator("section", {
      has: page.getByRole("heading", { name: "Lifecycle timeline" }),
    });
  const transactions = (page: Page) =>
    page.locator("section", {
      has: page.getByRole("heading", { name: "Transactions" }),
    });

  test("a seeded subscriber's row opens its page: header, actions, activation and the create call", async ({
    page,
  }) => {
    const id = SAMPLE_SUBSCRIBERS.chen;
    await page.goto("/dashboard/subscriptions");
    // Opened from the keyboard, the row's own key. `j` moving the cursor
    // proves the list has hydrated, so the Enter after it is not swallowed.
    const row = page.locator(`tr[id="${id}"]`);
    const rows = page.locator("tbody tr[aria-label^='Open subscription ']");
    await expect(async () => {
      await page.keyboard.press("j");
      await expect(rows.nth(1)).toBeFocused({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    await row.focus();
    await page.keyboard.press("Enter");
    await waitForSoftNavigation(page, `/dashboard/subscriptions/${id}`);

    await expect(
      page.getByRole("heading", { level: 1, name: id }),
    ).toBeVisible();
    await expect(page).toHaveTitle(new RegExp(`Subscription ${id}`));
    await expect(
      page.getByRole("button", { name: "Copy subscription ID" }),
    ).toBeVisible();
    // The row's own SubscriberActions. Which buttons it holds depends on the
    // status earlier tests in this file left Sarah's subscription in, so the
    // check is the note that always sits under them.
    await expect(
      page.getByText(/^Simulate runs offline billing events\./),
    ).toBeVisible();
    // The seeded activation delivery, by its own id: earlier tests in the
    // suite re-activate this subscription and add deliveries of their own.
    await expect(
      timeline(page).locator(
        `a[href="/dashboard/webhooks?event=${SAMPLE_EVENTS.subscriptionActivated}"]`,
      ),
    ).toHaveText("Subscription activated");
    // The seeded create call (MOCK-REQ-008) is one of the calls that named
    // the id; the newest five are listed, so the footer is what is certain.
    const calls = page.locator("section", {
      has: page.getByRole("heading", { name: "Recorded API calls" }),
    });
    await expect(
      calls.getByRole("link", { name: /that named this id$/ }),
    ).toHaveAttribute("href", new RegExp(`resource=${id}`));
    await expectNoSeriousA11yViolations(page, `/dashboard/subscriptions/${id}`);
  });

  test("a subscription created through the proxy lists its create call and its activation", async ({
    page,
    request,
  }) => {
    const created = await createSubscription(request, {
      base: PROXY,
      email: "object-page-proxy@test.example.com",
    });
    await approveOrder(request, created.id);
    await page.goto(`/dashboard/subscriptions/${created.id}`);
    const calls = page.locator("section", {
      has: page.getByRole("heading", { name: "Recorded API calls" }),
    });
    await expect(
      calls.getByRole("link", {
        name: "/v1/billing/subscriptions",
        exact: true,
      }),
    ).toHaveAttribute("href", /\/dashboard\/requests\?log=/);
    await expect(
      timeline(page).getByRole("link", { name: "Subscription activated" }),
    ).toHaveAttribute("href", /\/dashboard\/webhooks\?event=/);
  });

  test("Renew now and Fail payment redraw the page in place", async ({
    page,
    request,
  }) => {
    const id = await approvedSubscription(request, {
      email: "object-page@test.example.com",
    });
    await page.goto(`/dashboard/subscriptions/${id}`);
    const header = page
      .getByRole("heading", { level: 1, name: id })
      .locator("..");
    const sales = transactions(page).locator("tbody tr");
    const saleEntries = timeline(page).getByText(/^PAYMENT\.SALE\.COMPLETED/);
    // Activation may already have billed the first cycle; Renew now adds one.
    await expect(transactions(page)).toBeVisible();
    const salesBefore = await sales.count();
    const entriesBefore = await saleEntries.count();

    await simulate(page.locator("main"), "Renew now");
    await expect(saleEntries).toHaveCount(entriesBefore + 1);
    await expect(sales).toHaveCount(salesBefore + 1);
    await expect(sales.last()).toContainText("COMPLETED");
    await expect(page).toHaveURL(`/dashboard/subscriptions/${id}`);

    await simulate(page.locator("main"), "Fail payment");
    await expect(header.getByText("SUSPENDED", { exact: true })).toBeVisible();
    await expect(page.getByText("Outstanding balance")).toBeVisible();
    await expect(
      timeline(page).getByText(/^BILLING\.SUBSCRIPTION\.PAYMENT\.FAILED/),
    ).toBeVisible();
    await expect(
      timeline(page).getByText(/^BILLING\.SUBSCRIPTION\.SUSPENDED/),
    ).toBeVisible();
  });

  test("?tab=json opens the Resource JSON tab, survives a reload, and the tabs follow the ARIA pattern", async ({
    page,
  }) => {
    const id = SAMPLE_SUBSCRIBERS.chen;
    await page.goto(`/dashboard/subscriptions/${id}?tab=json`);
    const tabs = page.getByRole("tablist", { name: "Subscription views" });
    const json = tabs.getByRole("tab", { name: /^Resource JSON/ });
    const overview = tabs.getByRole("tab", { name: "Overview" });
    await expect(json).toHaveAttribute("aria-selected", "true");
    await expect(json).toHaveAttribute(
      "aria-controls",
      "subscription-panel-json",
    );
    await expect(overview).toHaveAttribute("tabindex", "-1");
    const body = page.getByRole("group", { name: "Subscription JSON" });
    await expect(body).toContainText(`"id": "${id}"`);
    await expect(body).toContainText("/api/paypal/v1/billing/subscriptions/");
    await expect(page.getByRole("button", { name: "Copy JSON" })).toBeVisible();
    // The JSON block sits below the fold of the scrolling <main>, where
    // axe's color-contrast throws instead of checking (#669, fitToViewport).
    await fitToViewport(page, page.locator("main"));
    await expectNoSeriousA11yViolations(
      page,
      `/dashboard/subscriptions/${id}?tab=json`,
    );

    await page.reload();
    await expect(json).toHaveAttribute("aria-selected", "true");

    // Arrows and Home/End move the selection, and it lands in the URL.
    await json.focus();
    await page.keyboard.press("Home");
    await waitForSoftNavigation(page, `/dashboard/subscriptions/${id}`);
    await expect(overview).toHaveAttribute("aria-selected", "true");
    await expect(overview).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await waitForSoftNavigation(
      page,
      `/dashboard/subscriptions/${id}?tab=json`,
    );
    await page.keyboard.press("End");
    await expect(json).toHaveAttribute("aria-selected", "true");
  });

  test("an id no subscription has gets a not-found page that links back", async ({
    page,
  }) => {
    const response = await page.goto("/dashboard/subscriptions/I-NO-SUCH-ID");
    expect(response?.status()).toBe(404);
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "No subscription has the id I-NO-SUCH-ID",
      }),
    ).toBeVisible();
    await page
      .getByRole("link", { name: "Open the Subscriptions list" })
      .click();
    await waitForSoftNavigation(page, "/dashboard/subscriptions");
  });

  test("a press on a row's own button does not open the row", async ({
    page,
    request,
  }) => {
    // A fresh ACTIVE subscription, so its row has a Simulate menu whatever
    // the shared seed's subscriptions were left as.
    const id = await approvedSubscription(request, {
      email: "row-button@test.example.com",
    });
    await page.goto("/dashboard/subscriptions");
    const row = page.locator(`tr[id="${id}"]`);
    const menu = await openSimulateMenu(row);
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(page).toHaveURL("/dashboard/subscriptions");
  });
});
