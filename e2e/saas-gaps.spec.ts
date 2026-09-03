import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { openSimulateMenu, simulate } from "./support/simulate";
import { authed } from "./support/api";

/**
 * The SaaS-shaped emulator features: partial refunds, eCheck-style pending
 * captures, subscription revise (plan changes), and trial cycles — the
 * week-two flows a subscription business hits that used to require real
 * sandbox.
 *
 * @action settleCaptureAction
 * @action endTrialNow
 */

const MOCK = "/api/mock";

/** Create, approve, and capture an order; returns its id. */
async function capturedOrder(
  request: APIRequestContext,
  amount: string,
): Promise<string> {
  const create = await request.post(`${MOCK}/v2/checkout/orders`, {
    headers: await authed(request),
    data: {
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value: amount } }],
    },
  });
  expect(create.status()).toBe(201);
  const { id } = (await create.json()) as { id: string };
  await request.get(`${MOCK}/approve?token=${id}`);
  const capture = await request.post(
    `${MOCK}/v2/checkout/orders/${id}/capture`,
    { headers: await authed(request) },
  );
  expect(capture.status()).toBe(201);
  return id;
}

/** Create + approve a subscription on the given plan; returns its id. */
async function activeSubscription(
  request: APIRequestContext,
  planId = "P-7K23456789",
): Promise<string> {
  const res = await request.post(`${MOCK}/v1/billing/subscriptions`, {
    headers: await authed(request),
    data: {
      plan_id: planId,
      subscriber: { email_address: "saas-gaps@test.example.com" },
    },
  });
  expect(res.status()).toBe(201);
  const { id } = (await res.json()) as { id: string };
  await request.get(`${MOCK}/approve?token=${id}`);
  return id;
}

test.describe("Trial cycles", () => {
  test("a trial subscription activates without a payment and converts via End trial", async ({
    page,
    request,
  }) => {
    // Subscribe to the seeded 14-day trial plan
    const id = await activeSubscription(request, "P-TRIAL14PRO");

    await page.goto("/dashboard/subscriptions");
    const row = page.locator(`tr[id="${id}"]`);
    await expect(row.getByText("ACTIVE", { exact: true })).toBeVisible();
    await expect(row.getByText(/TRIAL until/)).toBeVisible();

    // In trial the menu offers End trial, and no renewal at all
    const menu = await openSimulateMenu(row);
    await expect(
      menu.getByRole("menuitem", { name: "End trial" }),
    ).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Renew now" })).toHaveCount(
      0,
    );
    await page.keyboard.press("Escape");

    // Converting fires the FIRST real payment and clears the trial window
    await simulate(row, "End trial");
    await expect(row.getByText(/TRIAL until/)).toHaveCount(0);
    await expect(
      (await openSimulateMenu(row)).getByRole("menuitem", {
        name: "Renew now",
      }),
    ).toBeVisible();
    await page.keyboard.press("Escape");

    await page.goto("/dashboard/webhooks");
    await expect(
      page
        .getByRole("button", { name: /Inspect PAYMENT\.SALE\.COMPLETED/ })
        .first(),
    ).toBeVisible();
  });

  test("plans can be created via the API, trial cycles included", async ({
    request,
  }) => {
    // Real PayPal requires every plan to reference an existing product, and
    // the emulator enforces the same — create the parent product first.
    const productRes = await request.post(`${MOCK}/v1/catalogs/products`, {
      headers: await authed(request),
      data: { name: "Team Product" },
    });
    expect(productRes.status()).toBe(201);
    const { id: productId } = (await productRes.json()) as { id: string };

    const create = await request.post(`${MOCK}/v1/billing/plans`, {
      headers: await authed(request),
      data: {
        product_id: productId,
        name: "Team Annual (30-day trial)",
        payment_preferences: { auto_bill_outstanding: true },
        billing_cycles: [
          {
            tenure_type: "TRIAL",
            sequence: 1,
            total_cycles: 1,
            frequency: { interval_unit: "DAY", interval_count: 30 },
            pricing_scheme: {
              fixed_price: { value: "0", currency_code: "USD" },
            },
          },
          {
            tenure_type: "REGULAR",
            sequence: 2,
            frequency: { interval_unit: "YEAR", interval_count: 1 },
            pricing_scheme: {
              fixed_price: { value: "990.00", currency_code: "USD" },
            },
          },
        ],
      },
    });
    expect(create.status()).toBe(201);
    const { id } = (await create.json()) as { id: string };
    expect(id).toMatch(/^P-/);

    // The list echoes it back with the TRIAL cycle intact
    const list = await request.get(`${MOCK}/v1/billing/plans`, {
      headers: await authed(request),
    });
    const { plans } = (await list.json()) as {
      plans: Array<{
        id: string;
        billing_cycles: Array<{ tenure_type: string }>;
      }>;
    };
    const created = plans.find((p) => p.id === id);
    expect(created).toBeTruthy();
    expect(created!.billing_cycles.some((c) => c.tenure_type === "TRIAL")).toBe(
      true,
    );

    // A REGULAR cycle is mandatory: a schema-valid plan with only a trial 422s.
    const noRegular = await request.post(`${MOCK}/v1/billing/plans`, {
      headers: await authed(request),
      data: {
        product_id: productId,
        name: "Broken",
        payment_preferences: { auto_bill_outstanding: true },
        billing_cycles: [
          {
            tenure_type: "TRIAL",
            sequence: 1,
            total_cycles: 1,
            frequency: { interval_unit: "DAY", interval_count: 7 },
            pricing_scheme: {
              fixed_price: { value: "0", currency_code: "USD" },
            },
          },
        ],
      },
    });
    expect(noRegular.status()).toBe(422);

    // …and the product it references must exist, exactly like real PayPal.
    const noProduct = await request.post(`${MOCK}/v1/billing/plans`, {
      headers: await authed(request),
      data: {
        product_id: "PROD-DOES-NOT-EXIST",
        name: "Orphan",
        payment_preferences: { auto_bill_outstanding: true },
        billing_cycles: [
          {
            tenure_type: "REGULAR",
            sequence: 1,
            frequency: { interval_unit: "MONTH", interval_count: 1 },
            pricing_scheme: {
              fixed_price: { value: "9.00", currency_code: "USD" },
            },
          },
        ],
      },
    });
    expect(noProduct.status()).toBe(422);
  });
});

test.describe("Subscription revise (plan change)", () => {
  test("revise returns an approve link; only approval applies the plan change", async ({
    request,
  }) => {
    const id = await activeSubscription(request);

    // Find a different plan to move to
    const plansRes = await request.get(`${MOCK}/v1/billing/plans`, {
      headers: await authed(request),
    });
    const { plans } = (await plansRes.json()) as {
      plans: Array<{ id: string; name: string }>;
    };
    const target = plans.find((p) => p.id !== "P-7K23456789");
    expect(target).toBeTruthy();

    // Revise: 200 + approve link, but the plan has NOT changed yet
    const revise = await request.post(
      `${MOCK}/v1/billing/subscriptions/${id}/revise`,
      { headers: await authed(request), data: { plan_id: target!.id } },
    );
    expect(revise.status()).toBe(200);
    const reviseBody = (await revise.json()) as {
      plan_id: string;
      links: Array<{ rel: string }>;
    };
    expect(reviseBody.plan_id).toBe(target!.id);
    expect(reviseBody.links.some((l) => l.rel === "approve")).toBe(true);

    const before = await request.get(`${MOCK}/v1/billing/subscriptions/${id}`, {
      headers: await authed(request),
    });
    expect(((await before.json()) as { plan_id: string }).plan_id).toBe(
      "P-7K23456789",
    );

    // Buyer approves → plan applies
    await request.get(`${MOCK}/approve?token=${id}`);
    const after = await request.get(`${MOCK}/v1/billing/subscriptions/${id}`, {
      headers: await authed(request),
    });
    expect(((await after.json()) as { plan_id: string }).plan_id).toBe(
      target!.id,
    );
  });

  test("revise guards: unknown plan and non-ACTIVE subscriptions are refused", async ({
    request,
  }) => {
    const id = await activeSubscription(request);

    const badPlan = await request.post(
      `${MOCK}/v1/billing/subscriptions/${id}/revise`,
      { headers: await authed(request), data: { plan_id: "P-DOES-NOT-EXIST" } },
    );
    expect(badPlan.status()).toBe(422);

    await request.post(`${MOCK}/v1/billing/subscriptions/${id}/suspend`, {
      headers: await authed(request),
      data: { reason: "Customer paused" },
    });
    const suspended = await request.post(
      `${MOCK}/v1/billing/subscriptions/${id}/revise`,
      { headers: await authed(request), data: { plan_id: "P-7K23456789" } },
    );
    expect(suspended.status()).toBe(422);
    expect(
      ((await suspended.json()) as { details: Array<{ issue: string }> })
        .details[0].issue,
    ).toBe("SUBSCRIPTION_STATUS_INVALID");
  });

  test("Change plan from the table walks the approval flow and fires UPDATED", async ({
    page,
    request,
  }) => {
    const id = await activeSubscription(request);

    await page.goto("/dashboard/subscriptions");
    const row = page.locator(`tr[id="${id}"]`);
    await row.getByRole("button", { name: "Change plan" }).click();
    await row.getByRole("button", { name: "Request change" }).click();

    // The plan hasn't changed — the buyer must approve first
    const approve = row.getByRole("link", { name: "Approve change →" });
    await expect(approve).toBeVisible();
    await approve.click();

    await expect(
      page.getByText("Change plan with", { exact: false }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Approve payment" }).click();
    await expect(page.getByText("Plan change approved")).toBeVisible();

    // The UPDATED event landed in the feed
    await page.goto("/dashboard/webhooks");
    await expect(
      page
        .getByRole("button", { name: /Inspect BILLING\.SUBSCRIPTION\.UPDATED/ })
        .first(),
    ).toBeVisible();
  });
});

test.describe("eCheck pending settlement (.49 magic amount)", () => {
  test("capture returns PENDING/ECHECK; refunding is blocked; Settle completes it", async ({
    page,
    request,
  }) => {
    // .49 = eCheck: 201 but not settled
    const create = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: await authed(request),
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "60.49" } }],
      },
    });
    const { id } = (await create.json()) as { id: string };
    await request.get(`${MOCK}/approve?token=${id}`);

    const capture = await request.post(
      `${MOCK}/v2/checkout/orders/${id}/capture`,
      { headers: await authed(request) },
    );
    expect(capture.status()).toBe(201);
    const captureBody = (await capture.json()) as {
      purchase_units: Array<{
        payments: {
          captures: Array<{
            status: string;
            status_details?: { reason: string };
          }>;
        };
      }>;
    };
    const cap = captureBody.purchase_units[0].payments.captures[0];
    expect(cap.status).toBe("PENDING");
    expect(cap.status_details?.reason).toBe("ECHECK");

    // Refunding an unsettled capture fails with the real issue code
    const refund = await request.post(
      `${MOCK}/v2/payments/captures/CAP-${id.slice(4)}/refund`,
      { headers: await authed(request), data: {} },
    );
    expect(refund.status()).toBe(422);
    expect(
      ((await refund.json()) as { details: Array<{ issue: string }> })
        .details[0].issue,
    ).toBe("CAPTURE_STATUS_NOT_COMPLETED");

    // The row shows the settling state with Settle actions
    await page.goto(`/dashboard/payments?q=${id}`);
    const row = page.locator("tbody tr").filter({ hasText: id }).first();
    await expect(
      row.getByText("PENDING_SETTLEMENT", { exact: true }),
    ).toBeVisible();

    await row.getByRole("button", { name: "Settle", exact: true }).click();
    await expect(row.getByText("COMPLETED", { exact: true })).toBeVisible();

    // The webhook story: PENDING first, COMPLETED after settlement
    await page.goto("/dashboard/webhooks");
    await expect(
      page
        .getByRole("button", { name: /Inspect PAYMENT\.CAPTURE\.PENDING/ })
        .first(),
    ).toBeVisible();
  });

  test("a bounced settlement declines the payment", async ({
    page,
    request,
  }) => {
    const create = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: await authed(request),
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "31.49" } }],
      },
    });
    const { id } = (await create.json()) as { id: string };
    await request.get(`${MOCK}/approve?token=${id}`);
    await request.post(`${MOCK}/v2/checkout/orders/${id}/capture`, {
      headers: await authed(request),
    });

    await page.goto(`/dashboard/payments?q=${id}`);
    const row = page.locator("tbody tr").filter({ hasText: id }).first();
    await row.getByRole("button", { name: "Fail settlement" }).click();
    await expect(row.getByText("DECLINED", { exact: true })).toBeVisible();
  });
});

test.describe("Partial refunds", () => {
  test("partial → partial → over-limit 422 → final full refund", async ({
    request,
  }) => {
    const id = await capturedOrder(request, "100.00");
    const captureId = `CAP-${id.slice(4)}`;

    // First partial: 30.00
    const first = await request.post(
      `${MOCK}/v2/payments/captures/${captureId}/refund`,
      {
        headers: await authed(request),
        data: { amount: { value: "30.00", currency_code: "USD" } },
      },
    );
    expect(first.status()).toBe(201);
    expect(
      ((await first.json()) as { amount: { value: string } }).amount.value,
    ).toBe("30.00");

    // Over the remaining 70 → the real PayPal issue code
    const tooMuch = await request.post(
      `${MOCK}/v2/payments/captures/${captureId}/refund`,
      {
        headers: await authed(request),
        data: { amount: { value: "80.00", currency_code: "USD" } },
      },
    );
    expect(tooMuch.status()).toBe(422);
    const body = (await tooMuch.json()) as {
      details: Array<{ issue: string; description: string }>;
    };
    expect(body.details[0].issue).toBe("REFUND_AMOUNT_EXCEEDED");
    expect(body.details[0].description).toContain("70.00");

    // Zero is rejected too
    const zero = await request.post(
      `${MOCK}/v2/payments/captures/${captureId}/refund`,
      {
        headers: await authed(request),
        data: { amount: { value: "0", currency_code: "USD" } },
      },
    );
    expect(zero.status()).toBe(422);

    // No amount = refund the remaining 70 → capture fully refunded
    const rest = await request.post(
      `${MOCK}/v2/payments/captures/${captureId}/refund`,
      { headers: await authed(request), data: {} },
    );
    expect(rest.status()).toBe(201);
    expect(
      ((await rest.json()) as { amount: { value: string } }).amount.value,
    ).toBe("70.00");

    // A fifth attempt: fully refunded
    const again = await request.post(
      `${MOCK}/v2/payments/captures/${captureId}/refund`,
      { headers: await authed(request), data: {} },
    );
    expect(again.status()).toBe(422);
    const againBody = (await again.json()) as {
      details: Array<{ issue: string }>;
    };
    expect(againBody.details[0].issue).toBe("CAPTURE_FULLY_REFUNDED");
  });

  test("the Payments page shows partial-refund state and refunds more", async ({
    page,
    request,
  }) => {
    const id = await capturedOrder(request, "50.00");
    await request.post(
      `${MOCK}/v2/payments/captures/CAP-${id.slice(4)}/refund`,
      {
        headers: await authed(request),
        data: { amount: { value: "10.00", currency_code: "USD" } },
      },
    );

    await page.goto(`/dashboard/payments?q=${id}`);
    const row = page.locator("tbody tr").filter({ hasText: id }).first();
    await expect(
      row.getByText("PARTIALLY_REFUNDED", { exact: true }),
    ).toBeVisible();
    await expect(row.getByText("$10.00 refunded")).toBeVisible();

    // Refund more via the row action, editing the prefilled remaining amount
    await row.getByRole("button", { name: "Refund more" }).click();
    const input = row.getByLabel("Refund amount");
    await expect(input).toHaveValue("40.00");
    await input.fill("15.00");
    await row.getByRole("button", { name: "Yes, refund" }).click();

    await expect(row.getByText("$25.00 refunded")).toBeVisible();
    await expect(
      row.getByText("PARTIALLY_REFUNDED", { exact: true }),
    ).toBeVisible();
  });
});
