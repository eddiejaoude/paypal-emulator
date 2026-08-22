import {
  test,
  expect,
  type APIRequestContext,
  type Locator,
  type Page,
} from "@playwright/test";

/**
 * Money actions on the Orders page: capture, refund (with confirm),
 * authorize, and void (with confirm) — driven entirely from the table rows.
 */

const MOCK = "/api/mock";

async function createOrder(
  request: APIRequestContext,
  intent: "CAPTURE" | "AUTHORIZE",
  amount: string,
): Promise<string> {
  const res = await request.post(`${MOCK}/v2/checkout/orders`, {
    data: {
      intent,
      purchase_units: [{ amount: { currency_code: "USD", value: amount } }],
    },
  });
  expect(res.status()).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function approve(request: APIRequestContext, id: string): Promise<void> {
  const res = await request.get(`${MOCK}/approve?token=${id}`);
  expect(res.status()).toBe(200);
}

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
    const id = await createOrder(request, "CAPTURE", "61.00");
    await approve(request, id);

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
      await expect(row.getByText("Refund — no undo?")).toBeVisible({
        timeout: 2_000,
      });
    });
    await row.getByRole("button", { name: "Keep" }).click();
    await expect(row.getByText("COMPLETED", { exact: true })).toBeVisible();

    // …and goes through on confirm
    await clickRowAction(row, "Refund", async () => {
      await expect(row.getByText("Refund — no undo?")).toBeVisible({
        timeout: 2_000,
      });
    });
    await row.getByRole("button", { name: "Yes, refund" }).click();
    await expect(row.getByText("REFUNDED", { exact: true })).toBeVisible();
  });

  test("PENDING rows link to the buyer approval page", async ({
    page,
    request,
  }) => {
    const id = await createOrder(request, "CAPTURE", "62.00");

    await page.goto("/dashboard/payments");
    const row = orderRow(page, id);
    await expect(row.getByText("PENDING", { exact: true })).toBeVisible();

    await row.getByRole("link", { name: "Approve →" }).click();
    await expect(page).toHaveURL(new RegExp(`/approve\\?token=${id}`));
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
    const id = await createOrder(request, "AUTHORIZE", "63.00");
    await approve(request, id);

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
    const id = await createOrder(request, "AUTHORIZE", "64.00");
    await approve(request, id);

    await page.goto("/dashboard/payments");
    const row = orderRow(page, id);

    await clickRowAction(row, "Authorize", async () => {
      await expect(row.getByText("AUTHORIZED", { exact: true })).toBeVisible({
        timeout: 2_000,
      });
    });

    await clickRowAction(row, "Void", async () => {
      await expect(row.getByText("Void — releases the funds?")).toBeVisible({
        timeout: 2_000,
      });
    });
    await row.getByRole("button", { name: "Yes, void" }).click();
    await expect(row.getByText("VOIDED", { exact: true })).toBeVisible();

    // Terminal: no money buttons remain on the row
    await expect(row.getByRole("button", { name: "Capture" })).toHaveCount(0);
    await expect(row.getByRole("button", { name: "Refund" })).toHaveCount(0);
  });
});
