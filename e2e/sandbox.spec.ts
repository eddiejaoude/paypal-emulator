import { test, expect } from "./support/coverage-fixture";
import { approveOrder, createOrder } from "./support/api";
import { MODE_LABEL } from "@/lib/mode-copy";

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
    await expect(target).toContainText("built-in emulator at");

    // PayPal's card guidance is sandbox-only — those cards are declined by
    // the emulator, which has its own mechanism (magic amounts).
    await page.getByRole("button", { name: /Reference/ }).click();
    await expect(
      page.getByRole("heading", { name: /Magic Amounts/ }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Test Card Numbers" }),
    ).toHaveCount(0);
    await expect(page.getByText("CCREJECT-REFUSED")).toHaveCount(0);

    // Nothing is locked offline: the emulator is the safe place to press things.
    await expect(
      page.getByRole("button", {
        name: "POST /v2/checkout/orders",
        exact: true,
      }),
    ).toBeEnabled();
  });

  test("every section is one click away from the top, and the rail says where you are", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandbox");
    const rail = page.getByRole("navigation", { name: "Test Lab sections" });
    // The whole point: the navigation is on screen without scrolling.
    await expect(rail).toBeInViewport();

    const labels = await rail.getByRole("link").allTextContents();
    expect(labels).toEqual([
      "Orders",
      "Subscriptions",
      "Webhook simulator",
      "Scripted scenarios",
      "Endpoint reachability",
      "Reference",
    ]);

    // Every rail link points at a section that exists.
    for (const link of await rail.getByRole("link").all()) {
      const href = await link.getAttribute("href");
      await expect(page.locator(`${href}`)).toHaveCount(1);
    }

    // Following a rail link marks that section as where you are.
    const simulator = rail.getByRole("link", { name: "Webhook simulator" });
    await simulator.click();
    await expect(simulator).toHaveAttribute("aria-current", "location");

    // The Reference row is collapsed, so its rail link has to open it —
    // otherwise the anchor lands on a closed section.
    const reference = page.getByRole("button", { name: /Reference/ });
    await expect(reference).toHaveAttribute("aria-expanded", "false");
    await rail.getByRole("link", { name: "Reference" }).click();
    await expect(reference).toHaveAttribute("aria-expanded", "true");
    await expect(
      page.getByRole("heading", { name: /Magic Amounts/ }),
    ).toBeVisible();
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

    await orderId.fill("ORD-NOT-IN-STUDIO");
    await expect(orderId).toHaveValue("ORD-NOT-IN-STUDIO");
    await expect(knownOrders).toHaveValue("");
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

  test("the Create Order form precedes the scripted scenarios in DOM order", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandbox");
    const createOrder = page.getByText("Step 1 — Create order");
    const scenarios = page.getByRole("button", {
      name: /Scripted scenarios/,
    });
    await expect(createOrder).toBeVisible();
    // Collapsed by default — a summary row, not a wall of cards
    await expect(scenarios).toHaveAttribute("aria-expanded", "false");

    const createOrderComesFirst = await createOrder.evaluate(
      (el, other) =>
        !!(
          el.compareDocumentPosition(other as Node) &
          Node.DOCUMENT_POSITION_FOLLOWING
        ),
      await scenarios.elementHandle(),
    );
    expect(createOrderComesFirst).toBe(true);
  });

  test("create → capture(422) → approve → capture(201) flow via the form", async ({
    page,
    request,
  }) => {
    await page.goto("/dashboard/sandbox");

    // Step 1: create an order
    await page.getByLabel("Amount").fill("12.34");
    await page
      .getByRole("button", { name: "POST /v2/checkout/orders", exact: true })
      .click();
    await expect(page.getByText("201 Created").first()).toBeVisible();

    // The capture field auto-fills with the created order id
    const orderId = await page.getByLabel("Order ID").inputValue();
    expect(orderId).toMatch(/^ORD-/);

    // Step 2: capture before approval — the emulator teaches the real 422
    await page.getByRole("button", { name: /orders\/\{id\}\/capture/ }).click();
    await expect(
      page.getByText(/The order must be in APPROVED status/),
    ).toBeVisible();

    // Approve (offline approval is instant) and capture again
    await approveOrder(request, orderId);
    await page.getByRole("button", { name: /orders\/\{id\}\/capture/ }).click();
    await expect(page.getByText("201 Created").first()).toBeVisible();
    // Scope to the response viewer — the capture id also appears in the
    // sidebar activity feed now that emulator events are always recorded.
    await expect(
      page.locator("pre").filter({ hasText: `CAP-${orderId.slice(4)}` }),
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
