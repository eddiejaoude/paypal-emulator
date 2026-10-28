import type { Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { authed, createOrder, PROXY } from "./support/api";
import { expectNoSeriousA11yViolations, fitToViewport } from "./support/axe";
import { MODE_LABEL } from "@/lib/mode-copy";

/**
 * Comparing a sandbox answer with the emulator's (#358), end to end: a call
 * recorded against the sandbox, a call to the same operation recorded
 * offline, and the page that holds the two side by side.
 *
 * Rides the "switch" server, the one credentialed PayPal Emulator whose API target can
 * be flipped: the sandbox half needs a stored profile, the emulator half needs
 * offline, and the comparison exists precisely because those are two files.
 * The sandbox half is this server's fake PayPal, which answers an order read
 * whatever its mode (e2e/support/fake-paypal.mjs). The spec puts the toggle
 * back on the sandbox before it ends, because env-switch.spec.ts, after it on
 * the same server, starts from there.
 *
 * Every id is synthetic: the sandbox order id is shaped like PayPal's and
 * names no order, and the emulator mints its own.
 */

/** A PayPal-shaped order id the fake echoes back. Never a real order. */
const SANDBOX_ORDER = "1KN78152UX361932M";

/** A plan id the fake has never created, so sandbox answers it 404. */
const SANDBOX_PLAN = "P-5ML4271244454362WXNWU5NQ";

/** A bearer for the sandbox forward: the fake never checks it. */
const SANDBOX_HEADERS = { authorization: "Bearer e2e-contract-compare" };

const badge = (page: Page) => page.getByTestId("env-badge");

async function ensureMode(
  page: Page,
  target: "offline" | "sandbox",
): Promise<void> {
  await page.goto("/dashboard");
  if ((await badge(page).innerText()) === MODE_LABEL[target]) return;
  await page.getByTestId("env-toggle").click();
  await expect(badge(page)).toHaveText(MODE_LABEL[target], { timeout: 25_000 });
}

test.describe("Compare a sandbox answer with the emulator", () => {
  test.afterEach(async ({ page }) => {
    await ensureMode(page, "sandbox");
  });

  /**
   * @route /api/paypal/[...path]
   */
  test("lists the sandbox calls, refuses the ones it cannot compare, and classifies every difference", async ({
    page,
    request,
  }) => {
    await ensureMode(page, "sandbox");
    const read = await request.get(
      `${PROXY}/v2/checkout/orders/${SANDBOX_ORDER}`,
      { headers: SANDBOX_HEADERS },
    );
    expect(read.status()).toBe(200);
    // A plan read nothing on this server ever makes offline, so the step that
    // asks for the emulator's answer to it is empty however often this runs.
    const plan = await request.get(
      `${PROXY}/v1/billing/plans/${SANDBOX_PLAN}`,
      {
        headers: SANDBOX_HEADERS,
      },
    );
    expect(plan.status()).toBe(404);
    // Transaction Search is a PayPal API the emulator does not serve, so this
    // recording is listed with the reason it cannot be compared.
    const search = await request.get(
      `${PROXY}/v1/reporting/transactions?start_date=2026-09-01T00:00:00Z&end_date=2026-09-30T00:00:00Z`,
      { headers: SANDBOX_HEADERS },
    );
    expect(search.status()).toBe(200);

    // Step 1, from the API Requests header. A retry adds rows, so each is
    // read as the newest of its kind.
    await page.goto("/dashboard/requests");
    await page
      .getByRole("link", { name: "Compare sandbox answers with the emulator" })
      .click();
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "Compare with the emulator",
      }),
    ).toBeVisible();
    const sandboxStep = page.getByRole("region", {
      name: "1. Choose a sandbox answer",
    });
    const searchRow = sandboxStep
      .getByRole("row", { name: /\/v1\/reporting\/transactions/ })
      .first();
    await expect(searchRow).toContainText(
      "Unsupported: The emulator does not serve GET /v1/reporting/transactions",
    );
    await expect(searchRow.getByRole("link")).toHaveCount(0);

    // Step 2's empty state names the operation and how to fill it.
    await sandboxStep
      .getByRole("link", {
        name: `Compare with the emulator: GET /v1/billing/plans/${SANDBOX_PLAN}`,
      })
      .first()
      .click();
    await expect(
      page.getByText(
        "The emulator has not answered GET /v1/billing/plans/{id} yet.",
      ),
    ).toBeVisible();
    await page
      .getByRole("link", { name: "Choose a different sandbox answer" })
      .click();

    const compareOrder = page
      .getByRole("region", { name: "1. Choose a sandbox answer" })
      .getByRole("link", {
        name: `Compare with the emulator: GET /v2/checkout/orders/${SANDBOX_ORDER}`,
      })
      .first();
    const sandboxHref = await compareOrder.getAttribute("href");
    expect(sandboxHref).not.toBeNull();

    // The emulator half: the same read, offline, of an order the emulator
    // created. Its id is the emulator's own.
    await ensureMode(page, "offline");
    const order = await createOrder(request, { amount: "42.00", base: PROXY });
    const emulatorRead = await request.get(
      `${PROXY}/v2/checkout/orders/${order.id}`,
      { headers: await authed(request) },
    );
    expect(emulatorRead.status()).toBe(200);

    await page.goto(sandboxHref ?? "");
    await page
      .getByRole("region", { name: /^2\. Choose the emulator's answer/ })
      .getByRole("link", {
        name: `Compare these two: the emulator's GET /v2/checkout/orders/${order.id}`,
      })
      .click();

    // The two resources, apart.
    const sides = page.getByRole("region", {
      name: "Two answers from two different targets",
    });
    await expect(sides).toContainText(`Order ${SANDBOX_ORDER}`);
    await expect(sides).toContainText(`Order ${order.id}`);

    // A difference a field name could not explain: the fake reports the order
    // APPROVED, the emulator's fresh one is CREATED. GET order has been
    // compared by a credentialed run, and no recorded entry describes it.
    const differences = page.getByRole("region", {
      name: "Differences after normalization",
    });
    const statusRow = differences.getByRole("row", { name: /^status\b/ });
    await expect(statusRow).toContainText("Value changed");
    await expect(statusRow).toContainText('"APPROVED"');
    await expect(statusRow).toContainText('"CREATED"');
    await expect(statusRow).toContainText("New");
    // The fake sends a payer the emulator's unapproved order has not got.
    await expect(
      differences.getByRole("row", { name: /^payer\b/ }),
    ).toContainText("Removed");

    // The evidence the classification rests on.
    const evidence = page.getByRole("region", {
      name: "Evidence for GET /v2/checkout/orders/{id}",
    });
    await expect(
      evidence.getByRole("link", { name: "openapi/checkout_orders_v2.json" }),
    ).toHaveAttribute(
      "href",
      /^https:\/\/github\.com\/paypal\/paypal-rest-api-specifications\/blob\/[0-9a-f]{40}\/openapi\/checkout_orders_v2\.json$/,
    );
    await expect(evidence).toContainText("Last contract measurement");
    await expect(evidence.locator("time")).toHaveAttribute(
      "datetime",
      /^\d{4}-\d{2}-\d{2}$/,
    );

    // Workaround for an axe-core defect (#669): the differences table's
    // overflow-x-auto wrapper, a scroll region inside the scrolling <main>,
    // sits past the fold at this project's 1280 by 720, and color-contrast
    // threw on its first header instead of checking the page. Upstream and
    // the measurement are on fitToViewport.
    await fitToViewport(page, page.getByRole("main"));
    await expectNoSeriousA11yViolations(page, "/dashboard/requests/compare");
  });
});
