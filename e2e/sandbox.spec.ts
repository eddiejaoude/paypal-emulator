import type { Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { approveOrder, authed, createOrder } from "./support/api";
import { expectNoSeriousA11yViolations } from "./support/axe";
import { focusByTab } from "./support/focus";
import {
  expectSameDocumentURL,
  waitForSoftNavigation,
} from "./support/navigation";
import { envBase } from "./support/snippet-card";
import { MODE_LABEL } from "@/lib/mode-copy";
import {
  FAILURE_SCENARIO_COUNT,
  SCENARIO_LABEL,
} from "@/lib/emulator/scenario-cents";

const approvalDialog = (page: Page) =>
  page.getByRole("dialog", { name: "Simulated buyer approval" });

/** Create an order from Step 1 and wait for its 201. */
async function createFromForm(page: Page): Promise<void> {
  await page
    .getByRole("button", { name: "POST /v2/checkout/orders", exact: true })
    .click();
  await expect(page.getByText("201 Created").first()).toBeVisible();
}

/**
 * Approve in the overlay a Test Lab approve control opened, then close it
 * with Escape. Retried because the click can land before the card's buttons
 * hydrate, like e2e/approval-modal.spec.ts does. The button names what is
 * approved (#865), so the caller says which one it expects.
 */
async function approveInOverlay(
  page: Page,
  button: string,
  approved: string,
): Promise<void> {
  await expect(approvalDialog(page)).toBeVisible();
  await expect(async () => {
    await approvalDialog(page).getByRole("button", { name: button }).click();
    await expect(approvalDialog(page).getByText(approved)).toBeVisible({
      timeout: 2_000,
    });
  }).toPass({ timeout: 10_000 });
  await page.keyboard.press("Escape");
  await expect(approvalDialog(page)).toHaveCount(0);
}

/**
 * The Test Lab's API tester driven through the UI — create, fail an unapproved
 * capture the way real PayPal would, approve, capture. This is the OFFLINE
 * server, so its target is the emulator.
 *
 * @action sandboxCreateOrder
 * @action sandboxCaptureOrder
 */

test.describe("Test Lab", () => {
  test("names the local emulator as its target, twice, and offers no card tables", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandbox");
    await expect(
      page.getByRole("main").getByRole("heading", { level: 1 }),
    ).toHaveText("Test Lab");

    // ONE offline callout: the dashboard-wide strip, which sits above <main>.
    // The page's own violet card said the same thing 80px lower (#97), so the
    // page itself names the target exactly once — in the "Target:" line
    // asserted below, and nowhere else. Counted per region rather than over
    // the whole document: the strip and that line now share one label
    // (lib/mode-copy.ts), so a document-wide count says nothing about the
    // duplicate this guards.
    await expect(
      page
        .getByRole("region", { name: "Data source" })
        .locator("p", { hasText: new RegExp(MODE_LABEL.offline) }),
    ).toHaveCount(1);
    await expect(
      page
        .getByRole("main")
        .locator("p", { hasText: new RegExp(MODE_LABEL.offline) }),
    ).toHaveCount(1);
    // ...and that callout is the one that says the dashboard is on samples.
    // Matched on the subject rather than on the sentence, which is copy.
    await expect(
      page.getByRole("region", { name: "Data source" }),
    ).toContainText(/sample data/i);

    // The target, named before any control that makes a call (#6) — and again
    // beside the console, which is what is on screen once you have scrolled
    // to a form.
    const target = page.getByTestId("test-lab-target");
    await expect(target).toContainText(`Target: ${MODE_LABEL.offline}`);
    await expect(target).toBeInViewport();
    await expect(page.getByTestId("console-target")).toHaveText(
      MODE_LABEL.offline,
    );
    await expect(page.getByText(new RegExp(MODE_LABEL.sandbox))).toHaveCount(0);

    // What the dashboard strip cannot say: where the calls actually go.
    await expect(target).toContainText("hits the built-in emulator");

    // PayPal's card guidance is sandbox-only — those cards are declined by
    // the emulator, which has its own mechanism (magic amounts).
    await page.getByRole("tab", { name: "Reference" }).click();
    await expect(
      page.getByRole("heading", { name: /Magic Amounts/ }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Test Card Numbers" }),
    ).toHaveCount(0);
    await expect(page.getByText("CCREJECT-REFUSED")).toHaveCount(0);
    await page.getByRole("tab", { name: "Orders" }).click();

    // Nothing is locked offline: the emulator is the safe place to press things.
    await expect(
      page.getByRole("button", {
        name: "POST /v2/checkout/orders",
        exact: true,
      }),
    ).toBeEnabled();
  });

  test("the target card on Test Lab, API Explorer and Workflows hands out Connect's base URL, and a call made with it is recorded", async ({
    page,
    request,
  }) => {
    // Connect's PAYPAL_API_BASE, read off the block a developer copies.
    await page.goto("/dashboard/connect");
    const connectBase = await envBase(page, ".env (your app)");
    expect(connectBase).not.toBe("");
    // This server is not on 2999: PAYPAL_EMULATOR_MOCK_URL names its own port
    // (playwright.config.ts), so a card that composed its own URL on the
    // default port would differ here. tests/unit/mock-url-fence.test.ts holds
    // the 2999 default.
    const port = new URL(page.url()).port;
    expect(port).not.toBe("2999");
    expect(new URL(connectBase).port).toBe(port);
    expect(new URL(connectBase).pathname).toBe("/api/paypal");

    for (const [path, testId] of [
      ["/dashboard/sandbox", "test-lab-target"],
      ["/dashboard/explorer", "explorer-target"],
      ["/dashboard/workflows", "workflows-target"],
    ] as const) {
      await page.goto(path);
      const card = page.getByTestId(testId);
      // The one URL on the card, and it is Connect's: the emulator's direct
      // route answered without recording (#1044).
      await expect(card.locator("code")).toHaveText(connectBase);
      await expect(card).not.toContainText("/api/mock");
      await expectNoSeriousA11yViolations(page, `${path} target card`);

      // The keyboard reaches the card's Connect link, and Enter follows it.
      const connect = card.getByRole("link", { name: "Connect" });
      await focusByTab(page, connect);
      await expect(connect).toBeFocused();
      await page.keyboard.press("Enter");
      await waitForSoftNavigation(page, "/dashboard/connect");
    }

    // Created, then read back by id, through the card's URL: the read names
    // the order in its path, so its row can only be this call.
    const { id } = await createOrder(request, {
      base: connectBase,
      amount: "10.44",
    });
    const read = await request.get(`${connectBase}/v2/checkout/orders/${id}`, {
      headers: await authed(request),
    });
    expect(read.status()).toBe(200);
    await page.goto("/dashboard/requests");
    await expect(
      page
        .locator("tbody tr")
        .filter({ hasText: `/v2/checkout/orders/${id}` })
        .first(),
    ).toBeVisible();
  });

  test("task tabs keep state in the URL, support the keyboard, and follow browser history", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandbox");
    const tabs = page.getByRole("tablist", { name: "Test Lab tasks" });
    await expect(tabs).toBeInViewport();
    await expect(tabs.getByRole("tab")).toHaveText([
      "Orders",
      "Subscriptions",
      "Webhooks",
      "Scenarios",
      "Reference",
    ]);

    const orders = tabs.getByRole("tab", { name: "Orders" });
    const subscriptions = tabs.getByRole("tab", { name: "Subscriptions" });
    const webhooks = tabs.getByRole("tab", { name: "Webhooks" });
    const reference = tabs.getByRole("tab", { name: "Reference" });
    await expect(orders).toHaveAttribute("aria-selected", "true");
    await expect(page.getByLabel("Amount")).toBeVisible();
    await expect(page.getByLabel("Billing plan")).toBeHidden();

    // A tab switch is a history entry, and hidden panels stay mounted so a
    // partially completed request survives moving to another task.
    await page.getByLabel("Amount").fill("45.67");
    await subscriptions.click();
    await expectSameDocumentURL(page, "/dashboard/sandbox?tab=subscriptions");
    await expect(subscriptions).toHaveAttribute("aria-selected", "true");
    await expect(page.getByLabel("Amount")).toBeHidden();
    await expect(page.getByLabel("Billing plan")).toBeVisible();

    // Selection follows focus through the shared tab keyboard contract.
    await subscriptions.press("ArrowRight");
    await expectSameDocumentURL(page, "/dashboard/sandbox?tab=webhooks");
    await expect(webhooks).toBeFocused();
    await expect(webhooks).toHaveAttribute("aria-selected", "true");
    await expect(page.getByLabel("Event type").first()).toBeVisible();

    await webhooks.press("End");
    await expectSameDocumentURL(page, "/dashboard/sandbox?tab=reference");
    await expect(reference).toBeFocused();
    await expect(
      page.getByRole("heading", { name: /Magic Amounts/ }),
    ).toBeVisible();

    await page.goBack();
    await expect(webhooks).toHaveAttribute("aria-selected", "true");
    await page.goBack();
    await expect(subscriptions).toHaveAttribute("aria-selected", "true");
    await orders.click();
    await expect(page.getByLabel("Amount")).toHaveValue("45.67");
  });

  test("one shared response console holds the last call, whichever section fired it", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandbox");
    const console_ = page.getByRole("region", { name: "Response" });
    await expect(console_).toHaveCount(1);
    // One idle panel, not the four that used to stack down the page (#97).
    await expect(page.getByText("Response will appear here")).toHaveCount(1);

    await page.getByLabel("Amount").fill("21.00");
    await page
      .getByRole("button", { name: "POST /v2/checkout/orders", exact: true })
      .click();
    await expect(console_.getByText("201 Created")).toBeVisible();
    await expect(console_.getByText("Orders", { exact: true })).toBeVisible();
    await expect(page.getByText("Response will appear here")).toHaveCount(0);

    // A different section reports into the SAME panel, and there is still
    // only one.
    await page.getByRole("tab", { name: "Webhooks" }).click();
    await page.getByRole("button", { name: "Send mock event" }).click();
    await expect(
      console_.getByText("Webhook Simulator", { exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("region", { name: "Response" })).toHaveCount(1);
  });

  test("Step 2 starts with no selected order", async ({ page }) => {
    await page.goto("/dashboard/sandbox");
    await expect(page.getByLabel("Order ID")).toHaveValue("");
  });

  test("known order suggestions preserve free-form order ID entry", async ({
    page,
    request,
  }) => {
    const knownOrder = await createOrder(request, { intent: "AUTHORIZE" });
    await approveOrder(request, knownOrder.id);
    await page.goto("/dashboard/sandbox");
    const orderId = page.getByLabel("Order ID");
    const knownOrders = page.getByLabel("Known order (optional)");
    await expect(
      knownOrders.locator(`option[value="${knownOrder.id}"]`),
    ).toHaveText(`${knownOrder.id} · APPROVED · AUTHORIZE`);

    const authorize = page.getByRole("button", {
      name: "POST /v2/checkout/orders/{id}/authorize",
    });
    // A key pressed before hydration is swallowed, so retry the keyboard-only
    // selection until React has attached the select handler.
    await expect(async () => {
      await knownOrders.selectOption("");
      await knownOrders.focus();
      await page.keyboard.type(knownOrder.id);
      await expect(orderId).toHaveValue(knownOrder.id, { timeout: 1_000 });
      await expect(authorize).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });

    await orderId.fill("ORD-NOT-IN-PAYPAL-EMULATOR");
    await expect(orderId).toHaveValue("ORD-NOT-IN-PAYPAL-EMULATOR");
    await expect(knownOrders).toHaveValue("");
  });

  test("hands a documented test scenario for an order step to the API Explorer", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandbox");
    await page.getByText("Test scenarios for this call").first().click();
    await page
      .getByLabel("Test scenario", { exact: true })
      .first()
      .selectOption({ label: "Expired card" });
    await expect(
      page.getByTestId("test-lab-create-scenario-expected"),
    ).toContainText("5400 (EXPIRED_CARD)");

    await page.getByRole("link", { name: "Open in API Explorer" }).click();
    await waitForSoftNavigation(page, /\/dashboard\/explorer\?op=/);
    await expect(page.getByLabel("Test scenario", { exact: true })).toHaveValue(
      "decline-CCREJECT-EC",
    );
  });

  test("sandbox account logins are a link, not a second copy of the Accounts page", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandbox");
    await expect(
      page.getByText("sb-merchant@business.example.com"),
    ).toHaveCount(0);
    const link = page.getByRole("link", { name: "Accounts page" });
    await expect(link).toBeVisible();
    await link.click();
    await expect(
      page.getByRole("heading", { level: 1, name: "Sandbox Accounts" }),
    ).toBeVisible();
  });

  test("the Scenarios task exposes its cards without another disclosure", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandbox?tab=scenarios");
    await expect(
      page.getByRole("tab", { name: "Scenarios", selected: true }),
    ).toBeVisible();
    await expect(page.getByText("A subscriber's first quarter")).toBeVisible();
  });

  test("create → approve in the overlay → capture(201) without leaving the Test Lab", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandbox");
    await page.getByLabel("Amount").fill("12.35");
    await createFromForm(page);
    const orderId = await page.getByLabel("Order ID").inputValue();
    expect(orderId).toMatch(/^ORD-/);

    // Offline there is no sandbox buyer to send them to: the hint names the
    // step and carries the control that takes it, in place.
    await expect(page.getByText(/sandbox buyer/)).toHaveCount(0);
    const approve = page.getByRole("button", { name: "Approve as the buyer" });
    await expect(approve).toHaveCount(1);
    // Nor does the console offer a way around it: its chips name the order
    // and nothing in it opens the standalone approve page in a new tab
    // (#1091).
    const response = page.getByRole("region", { name: "Response" });
    await expect(response.getByRole("link", { name: /ORD-/ })).toBeVisible();
    await expect(response.getByText("approveUrl")).toHaveCount(0);
    await expect(response.locator('a[target="_blank"]')).toHaveCount(0);
    const pages = page.context().pages().length;
    await approve.click();

    // The consent opens over the Test Lab, not in a new tab, URL masked.
    await expect(approvalDialog(page).getByText("$12.35")).toBeVisible();
    await waitForSoftNavigation(
      page,
      new RegExp(`/approve\\?token=${orderId}$`),
    );
    await expect(
      page.getByRole("main").getByRole("heading", { level: 1 }),
    ).toHaveText("Test Lab");
    await approveInOverlay(page, "Approve payment", "Order approved");

    // Closed: back on the Test Lab, focus on the control that opened it, and
    // the order id still in step 2.
    await expect(page).toHaveURL(/\/dashboard\/sandbox$/);
    await expect(approve).toBeFocused();
    await expect(page.getByLabel("Order ID")).toHaveValue(orderId);
    await page.getByRole("button", { name: /orders\/\{id\}\/capture/ }).click();
    await expect(page.getByText("201 Created").first()).toBeVisible();
    await expect(
      page.locator("pre").filter({ hasText: `CAP-${orderId.slice(4)}` }),
    ).toBeVisible();
    expect(page.context().pages()).toHaveLength(pages);
  });

  test("create → capture(422) → approve from the hint → capture(201) flow via the form", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandbox");

    // Step 1: create an order
    await page.getByLabel("Amount").fill("12.34");
    await createFromForm(page);

    // The capture field auto-fills with the created order id
    const orderId = await page.getByLabel("Order ID").inputValue();
    expect(orderId).toMatch(/^ORD-/);

    // Step 2: capture before approval — the emulator teaches the real 422,
    // and the hint carries the approve control that answers it.
    await page.getByRole("button", { name: /orders\/\{id\}\/capture/ }).click();
    const hint = page
      .getByText(/The order must be in APPROVED status/)
      .locator("..");
    await expect(hint).toContainText("Approve it as the buyer first.");
    const approve = hint.getByRole("button", { name: "Approve as the buyer" });
    await approve.click();
    await expect(approvalDialog(page).getByText("$12.34")).toBeVisible();
    await approveInOverlay(page, "Approve payment", "Order approved");
    await expect(approve).toBeFocused();

    // Capture again, now approved
    await page.getByRole("button", { name: /orders\/\{id\}\/capture/ }).click();
    await expect(page.getByText("201 Created").first()).toBeVisible();
    // Scope to the response viewer — the capture id also appears in the
    // sidebar activity feed now that emulator events are always recorded.
    await expect(
      page.locator("pre").filter({ hasText: `CAP-${orderId.slice(4)}` }),
    ).toBeVisible();
  });

  test("a subscription approves in the overlay and leaves the Subscriptions task on screen", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandbox?tab=subscriptions");
    await page
      .getByLabel("Subscriber email")
      .fill("test-lab-overlay@personal.example.com");
    await page
      .getByRole("button", { name: "POST /v1/billing/subscriptions" })
      .click();
    await expect(page.getByText("201 Created").first()).toBeVisible();
    await expect(page.getByText(/sandbox buyer/)).toHaveCount(0);
    // The console names the subscription and opens nothing in a new tab: the
    // panel's own control is the one route to approval offline (#1091).
    const response = page.getByRole("region", { name: "Response" });
    await expect(response.getByRole("link", { name: /I-/ })).toBeVisible();
    await expect(response.locator('a[target="_blank"]')).toHaveCount(0);

    const approve = page.getByRole("button", { name: "Approve as the buyer" });
    await approve.click();
    await expect(approvalDialog(page)).toContainText(
      "test-lab-overlay@personal.example.com",
    );
    // The panel stays the one the reader was on while the URL is masked.
    await expect(page.getByLabel("Billing plan")).toBeVisible();
    // PayPal Emulator's own /approve is the create call's return_url; following it
    // would be a hard navigation out of the overlay, so approval settles in
    // place instead.
    await approveInOverlay(
      page,
      "Approve subscription",
      "Subscription approved",
    );

    await expect(page).toHaveURL(/\/dashboard\/sandbox\?tab=subscriptions$/);
    await expect(
      page.getByRole("tab", { name: "Subscriptions", selected: true }),
    ).toBeVisible();
    await expect(approve).toBeFocused();
  });

  test("magic amount chips fill the Amount field, one per scenario plus success", async ({
    page,
    request,
  }) => {
    await page.goto("/dashboard/sandbox");
    const chips = page
      .getByRole("group", { name: "Emulator scenarios" })
      .getByRole("button");
    await expect(chips).toHaveCount(FAILURE_SCENARIO_COUNT + 1);
    await expect(chips.first()).toHaveText("10.00 Success");

    const amount = page.getByLabel("Amount");
    await page
      .getByRole("button", {
        name: `10.19 ${SCENARIO_LABEL.instrument_declined}`,
      })
      .click();
    await expect(amount).toHaveValue("10.19");
    expect(
      await amount.evaluate((el) => (el as HTMLInputElement).checkValidity()),
    ).toBe(true);

    // Creating with it selects the scenario: once approved, the capture is
    // the documented decline, and the hint does not mistake that 422 for a
    // missing approval.
    await createFromForm(page);
    const orderId = await page.getByLabel("Order ID").inputValue();
    await approveOrder(request, orderId);
    await page.getByRole("button", { name: /orders\/\{id\}\/capture/ }).click();
    await expect(page.getByText(/INSTRUMENT_DECLINED/).first()).toBeVisible();
    await expect(
      page.getByText(/The order must be in APPROVED status/),
    ).toHaveCount(0);
    await expect(
      page.getByText("The call failed. See the response for details."),
    ).toBeVisible();
  });

  test("amount field rejects non-numeric input via validation", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandbox");
    const amount = page.getByLabel("Amount");
    await amount.fill("abc");
    await page
      .getByRole("button", { name: "POST /v2/checkout/orders", exact: true })
      .click();
    // Browser-native pattern validation blocks submission
    const invalid = await amount.evaluate(
      (el) => !(el as HTMLInputElement).checkValidity(),
    );
    expect(invalid).toBe(true);
  });

  test("the amount is refused SERVER-side when the input's validation is bypassed", async ({
    page,
  }) => {
    // The test above proves the browser's `pattern` refuses "abc" — and that
    // is ALL it proves. A Server Action is a public POST that never sees an
    // HTML attribute, so the same amount is pushed past the attribute here:
    // type it (React holds "abc"), then strip the constraints so the form
    // actually submits, which is what any client could do (#173).
    await page.goto("/dashboard/sandbox");
    const amount = page.getByLabel("Amount");
    await amount.fill("abc");
    await amount.evaluate((el) => {
      el.removeAttribute("pattern");
      el.removeAttribute("required");
    });
    await expect(amount).toHaveValue("abc");

    await page
      .getByRole("button", { name: "POST /v2/checkout/orders", exact: true })
      .click();

    // The action's own refusal, in the response console.
    await expect(
      page.getByText(/Enter an amount greater than zero/),
    ).toBeVisible();
    // And no order: nothing reached the emulator, so there is no 201 and no
    // id for step 2.
    await expect(page.getByText("201 Created")).toHaveCount(0);
    await expect(page.getByLabel("Order ID")).toHaveValue("");
  });
});
