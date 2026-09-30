import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { MOCK, authed } from "./support/api";
import { focusByTab } from "./support/focus";
import { SAMPLE_PAYOUT_BATCHES } from "@/lib/sample-ids";

/**
 * The payout journey, offline: a batch created PENDING, advanced to
 * PROCESSING, then completed so each item lands on the outcome its own amount
 * selects — with the documented batch and item webhooks fired along the way.
 *
 * @action processPayoutBatchAction
 * @action completePayoutBatchAction
 * @action cancelPayoutItemAction
 */

/**
 * Batch chips are matched by status inside the batch heading because a batch
 * and its items can both show words like PENDING.
 */
const BATCH_PENDING =
  "Accepted by PayPal's preliminary checks, not processing yet";
const BATCH_PROCESSING = "PayPal is paying the items out";
const BATCH_SUCCESS =
  "The batch finished. Check each item because a batch can succeed with failed or unclaimed items in it.";
const BATCH_DENIED = "Refused outright. Nothing was paid.";
const ITEM_RETURNED =
  "Returned to you because it was cancelled or never claimed.";
const ITEM_UNCLAIMED =
  "The recipient has no PayPal account yet. They have 30 days to claim it, then it returns to you.";

function batchStatus(page: Page, status: string): Locator {
  return page
    .getByRole("heading", { level: 1 })
    .getByRole("button", { name: status, exact: true });
}

async function expectDescription(trigger: Locator, description: string) {
  await expect(trigger).toBeVisible();
  await expect(trigger).toHaveAccessibleDescription(description);
}

/** A batch summary tile's value, by its label. */
function summaryValue(page: Page, label: string): Locator {
  return page
    .getByRole("term")
    .filter({ hasText: new RegExp(`^${label}$`) })
    .locator("xpath=following-sibling::dd[1]");
}

interface WireBatch {
  batch_header: {
    payout_batch_id: string;
    batch_status: string;
    amount: { value: string };
    fees: { value: string };
  };
  items?: Array<{
    payout_item_id: string;
    transaction_status: string;
    payout_item: { amount: { value: string } };
  }>;
  links: Array<{ rel: string; href: string }>;
}

let batchSeq = 0;

/** `emailSubject: null` sends a header with no subject, which PayPal allows. */
async function createBatch(
  request: APIRequestContext,
  values: string[],
  emailSubject: string | null = "You have money",
): Promise<string> {
  batchSeq += 1;
  const res = await request.post(`${MOCK}/v1/payments/payouts`, {
    headers: await authed(request),
    data: {
      sender_batch_header: {
        sender_batch_id: `e2e-payout-${Date.now()}-${batchSeq}`,
        ...(emailSubject === null ? {} : { email_subject: emailSubject }),
      },
      items: values.map((value, index) => ({
        recipient_type: "EMAIL",
        receiver: `e2e-payee-${index}@test.example.com`,
        amount: { currency: "USD", value },
        sender_item_id: `e2e-item-${batchSeq}-${index}`,
      })),
    },
  });
  expect(res.status()).toBe(201);
  const created = (await res.json()) as WireBatch;
  expect(created.batch_header.batch_status).toBe("PENDING");
  // The create carries the header only — never the items.
  expect(created).not.toHaveProperty("items");
  return created.batch_header.payout_batch_id;
}

async function readBatch(
  request: APIRequestContext,
  id: string,
): Promise<WireBatch> {
  const res = await request.get(`${MOCK}/v1/payments/payouts/${id}`, {
    headers: await authed(request),
  });
  expect(res.status()).toBe(200);
  return (await res.json()) as WireBatch;
}

test.describe("Payouts API", () => {
  test("PENDING → PROCESSING → SUCCESS, settling every item by its amount", async ({
    page,
    request,
  }) => {
    // .00 succeeds, .09 fails, .49 goes unclaimed.
    const id = await createBatch(request, ["120.00", "60.09", "40.49"]);

    await page.goto(`/dashboard/payouts/${id}`);
    await expectDescription(batchStatus(page, "PENDING"), BATCH_PENDING);

    await page.getByRole("button", { name: "Process batch" }).click();
    await expectDescription(batchStatus(page, "PROCESSING"), BATCH_PROCESSING);
    await expect(
      page.getByRole("status", { name: "Action updates" }),
    ).toContainText("PAYMENT.PAYOUTSBATCH.PROCESSING");

    // The fee only appears once the batch is processing.
    const processing = await readBatch(request, id);
    expect(Number(processing.batch_header.fees.value)).toBeGreaterThan(0);

    await page.getByRole("button", { name: "Complete batch" }).click();
    await expectDescription(batchStatus(page, "SUCCESS"), BATCH_SUCCESS);
    await expect(
      page.getByRole("status", { name: "Action updates" }),
    ).toContainText("PAYMENT.PAYOUTSBATCH.SUCCESS");

    const done = await readBatch(request, id);
    const status = (value: string) =>
      done.items?.find((i) => i.payout_item.amount.value === value)
        ?.transaction_status;
    // A batch closes SUCCESS even holding a failed item — read the items.
    expect(done.batch_header.batch_status).toBe("SUCCESS");
    expect(status("120.00")).toBe("SUCCESS");
    expect(status("60.09")).toBe("FAILED");
    expect(status("40.49")).toBe("UNCLAIMED");

    // The unclaimed item can be cancelled — and comes back RETURNED.
    const unclaimed = done.items?.find(
      (i) => i.transaction_status === "UNCLAIMED",
    );
    await page.getByRole("button", { name: "Cancel payout" }).click();
    await expectDescription(
      page.getByRole("button", { name: "UNCLAIMED", exact: true }),
      ITEM_UNCLAIMED,
    );
    await page.getByRole("button", { name: "Yes, cancel" }).click();
    await expectDescription(
      page.getByRole("button", { name: "RETURNED", exact: true }),
      ITEM_RETURNED,
    );
    await expect(page.locator("#main")).toBeFocused();
    const item = await request.get(
      `${MOCK}/v1/payments/payouts-item/${unclaimed?.payout_item_id}`,
      { headers: await authed(request) },
    );
    expect(
      ((await item.json()) as { transaction_status: string })
        .transaction_status,
    ).toBe("RETURNED");
  });

  test("a .19 amount denies the whole batch, paying nothing", async ({
    page,
    request,
  }) => {
    const id = await createBatch(request, ["90.19", "10.00"]);

    await page.goto(`/dashboard/payouts/${id}`);
    await page.getByRole("button", { name: "Process batch" }).click();
    await expectDescription(batchStatus(page, "DENIED"), BATCH_DENIED);
    await expect(
      page.getByRole("status", { name: "Action updates" }),
    ).toContainText("PAYMENT.PAYOUTSBATCH.DENIED");

    const denied = await readBatch(request, id);
    expect(denied.batch_header.batch_status).toBe("DENIED");
    expect(denied.batch_header.fees.value).toBe("0.00");
    // Nothing processed: every item is still where it started.
    expect(denied.items?.every((i) => i.transaction_status === "PENDING")).toBe(
      true,
    );
  });

  test("refuses a duplicate sender_batch_id and links to the original", async ({
    request,
  }) => {
    const senderBatchId = `e2e-duplicate-${Date.now()}`;
    const payload = {
      sender_batch_header: { sender_batch_id: senderBatchId },
      items: [
        {
          recipient_type: "EMAIL",
          receiver: "e2e-dup@test.example.com",
          amount: { currency: "USD", value: "12.00" },
        },
      ],
    };
    const first = await request.post(`${MOCK}/v1/payments/payouts`, {
      headers: await authed(request),
      data: payload,
    });
    expect(first.status()).toBe(201);
    const id = ((await first.json()) as WireBatch).batch_header.payout_batch_id;

    const again = await request.post(`${MOCK}/v1/payments/payouts`, {
      headers: await authed(request),
      data: payload,
    });
    expect(again.status()).toBe(400);
    const links = ((await again.json()) as { links: Array<{ href: string }> })
      .links;
    expect(links.some((link) => link.href.includes(id))).toBe(true);
  });
});

test.describe("Payouts page", () => {
  test("lists the seeded batches with the step each one allows", async ({
    page,
  }) => {
    await page.goto("/dashboard/payouts");
    await expect(
      page.getByRole("heading", { name: "Payouts", level: 1 }),
    ).toBeVisible();

    const pending = page
      .locator("tbody tr")
      .filter({ hasText: SAMPLE_PAYOUT_BATCHES.pending });
    await expect(
      pending.getByRole("button", { name: "Process batch" }),
    ).toBeVisible();

    const processing = page
      .locator("tbody tr")
      .filter({ hasText: SAMPLE_PAYOUT_BATCHES.processing });
    await expect(
      processing.getByRole("button", { name: "Complete batch" }),
    ).toBeVisible();

    // A finished batch offers no time travel.
    const success = page
      .locator("tbody tr")
      .filter({ hasText: SAMPLE_PAYOUT_BATCHES.success });
    await expect(success.getByRole("button", { name: /batch/ })).toHaveCount(0);
  });

  test("shows and associates a batch explanation for keyboard users", async ({
    page,
  }) => {
    if (process.env.PW_PR_EVIDENCE === "1") {
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    await page.goto("/dashboard/payouts");
    const row = page
      .locator("tbody tr")
      .filter({ hasText: SAMPLE_PAYOUT_BATCHES.pending });
    const trigger = row.getByRole("button", {
      name: "PENDING",
      exact: true,
    });

    await expect(trigger).toBeVisible();
    await focusByTab(page, trigger);

    const descriptionId = await trigger.getAttribute("aria-describedby");
    expect(descriptionId).toBeTruthy();
    const explanation = page.locator(`[id=${JSON.stringify(descriptionId)}]`);
    await expect(explanation).toBeVisible();
    await expect(explanation).toHaveText(BATCH_PENDING);
    await expect(trigger).toBeFocused();
    if (process.env.PW_PR_EVIDENCE === "1") {
      await page.screenshot({
        path: "test-results/pr-evidence/after/payout-status-explanation.png",
      });
    }
    await expect(page.getByTitle(BATCH_PENDING)).toHaveCount(0);

    await page.keyboard.press("Escape");
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(explanation).toHaveClass("sr-only");
    await expect(trigger).toBeFocused();
  });

  test("opens a batch and shows every item's own outcome", async ({ page }) => {
    await page.goto("/dashboard/payouts");
    await page
      .locator("tbody tr")
      .filter({ hasText: SAMPLE_PAYOUT_BATCHES.success })
      .click();
    await expect(page).toHaveURL(
      new RegExp(`/dashboard/payouts/${SAMPLE_PAYOUT_BATCHES.success}`),
    );
    // The seeded SUCCESS batch holds one landed payout and one unclaimed one.
    await expectDescription(
      page.getByRole("button", { name: "UNCLAIMED", exact: true }),
      ITEM_UNCLAIMED,
    );
    await expect(
      page.getByRole("button", { name: "Cancel payout" }),
    ).toBeVisible();
  });

  test("names every empty field of a batch that has not finished", async ({
    page,
    request,
  }) => {
    // #578: no email subject, not processed yet, so no completion time and
    // no transaction id on its item. Each empty field says so in words: a
    // lone dash in a <dd> or a cell reads as nothing at all to a screen
    // reader, which announced the label and then nothing.
    const id = await createBatch(request, ["15.00"], null);
    await page.goto(`/dashboard/payouts/${id}`);
    await expectDescription(batchStatus(page, "PENDING"), BATCH_PENDING);

    await expect(summaryValue(page, "Completed")).toHaveText("Not completed");
    await expect(summaryValue(page, "Email subject")).toHaveText("None");
    const item = page
      .getByRole("row")
      .filter({ hasText: "e2e-payee-0@test.example.com" });
    await expect(
      item.getByRole("cell", { name: "None", exact: true }),
    ).toBeVisible();

    const bareDash = /^\s*[—–-]\s*$/;
    await expect(
      page.getByRole("definition").filter({ hasText: bareDash }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("cell").filter({ hasText: bareDash }),
    ).toHaveCount(0);
  });
});
