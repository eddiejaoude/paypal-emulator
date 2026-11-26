import { createClient } from "@libsql/client";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { expectNoSeriousA11yViolations } from "./support/axe";
import { E2E_DATA_DIRS } from "./support/data-dirs.mjs";
import { MOCK, PROXY, authed } from "./support/api";
import { focusByTab } from "./support/focus";
import { waitForSoftNavigation } from "./support/navigation";
import { SAMPLE_PAYOUT_BATCHES, SAMPLE_PAYOUT_ITEMS } from "@/lib/sample-ids";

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
    await waitForSoftNavigation(
      page,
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

/**
 * The list's pager (#532). It used to render the newest 100 batches and stop,
 * with a footer that said "150 batches" and no way to reach the other 50.
 *
 * The rows are written straight to this server's database, the way the
 * invoices pager in e2e/invoices.spec.ts seeds its own, rather than created
 * through the emulator: a hundred creates would fire a hundred batch webhooks
 * into the shared event feed. They are dated in 2001, older than every row
 * the suite makes, so they fill the list from the bottom and no other spec's
 * batch moves to page 2. SUCCESS, so the rows carry no time-travel buttons
 * and the tab walk stays short; each has the one item a batch always has.
 *
 * Removed in afterEach rather than a `finally`: a timeout abandons the body
 * mid-await, and 100-odd rows left behind would page the list for every
 * later spec.
 */
test.describe("Payouts list paging", () => {
  const DB = `file:${E2E_DATA_DIRS.offline}/offline.db`;
  const TOTAL = 150;
  const PAGE_SIZE = 100;
  const ID_PREFIX = "PAYOUT-PAGER-";
  /** Row `n` of the whole list, counted from the newest. */
  const rowId = (n: number) => `${ID_PREFIX}${String(n).padStart(5, "0")}`;

  test.beforeEach(async () => {
    const db = createClient({ url: DB });
    try {
      const existing = Number(
        (await db.execute("SELECT COUNT(*) AS n FROM payout_batches")).rows[0]
          ?.n,
      );
      // Every row on page 2 has to be one of these, or "row 101" names
      // whatever the suite happened to create.
      expect(existing, "payout batches before seeding").toBeLessThanOrEqual(
        PAGE_SIZE,
      );
      const rows = [];
      for (let n = existing + 1; n <= TOTAL; n += 1) {
        // One second apart, older as n grows, so newest-first order is row
        // order.
        const at = new Date(Date.UTC(2001, 0, 1) - n * 1000).toISOString();
        rows.push(
          {
            sql: `INSERT INTO payout_batches (id, status, sender_batch_id,
                    amount, currency, fees, created_at, updated_at,
                    completed_at)
                  VALUES (?, 'SUCCESS', ?, 10, 'USD', 0, ?, ?, ?)`,
            args: [rowId(n), `pager-${n}`, at, at, at],
          },
          {
            sql: `INSERT INTO payout_items (id, batch_id, status, amount,
                    currency, receiver, recipient_type, sender_item_id,
                    transaction_id, created_at, updated_at)
                  VALUES (?, ?, 'SUCCESS', 10, 'USD', ?, 'EMAIL', ?, ?, ?, ?)`,
            args: [
              `${rowId(n)}-ITEM`,
              rowId(n),
              `row-${n}@pager.example.com`,
              `pager-item-${n}`,
              `TXN-${rowId(n)}`,
              at,
              at,
            ],
          },
        );
      }
      await db.batch(rows, "write");
    } finally {
      db.close();
    }
  });

  test.afterEach(async () => {
    const db = createClient({ url: DB });
    try {
      await db.batch(
        [
          {
            sql: "DELETE FROM payout_items WHERE batch_id LIKE ?",
            args: [`${ID_PREFIX}%`],
          },
          {
            sql: "DELETE FROM payout_batches WHERE id LIKE ?",
            args: [`${ID_PREFIX}%`],
          },
        ],
        "write",
      );
    } finally {
      db.close();
    }
  });

  test("walks to page 2 by keyboard and opens a row from it", async ({
    page,
  }) => {
    await page.goto("/dashboard/payouts");
    const pager = page.getByRole("navigation", {
      name: "payout batches pagination",
    });
    await expect(pager).toContainText("1 to 100 of 150 payout batches");

    // The pager is the last stop on the page, so the walk to it is backwards
    // from the end rather than forwards through 100 rows.
    const next = pager.getByRole("link", { name: "Next", exact: true });
    for (let presses = 0; presses < 5; presses += 1) {
      if (await next.evaluate((node) => node === document.activeElement)) {
        break;
      }
      await page.keyboard.press("Shift+Tab");
    }
    await expect(next).toBeFocused();
    await page.keyboard.press("Enter");

    await waitForSoftNavigation(page, /\/dashboard\/payouts\?page=2$/);
    await expect(pager).toContainText("101 to 150 of 150 payout batches");
    // Announced, not just drawn: the live region is what a screen reader
    // hears after Next, because focus has nowhere left to go on the last page.
    const current = pager.getByText("Page 2 of 2");
    await expect(current).toHaveAttribute("aria-live", "polite");
    await expect(page.locator("tbody tr")).toHaveCount(TOTAL - PAGE_SIZE);
    // The headline is still every batch's, not the page's.
    await expect(page.locator("h1 + p")).toContainText("of 150 batches");
    const first = page.getByRole("row", {
      name: `Open payout batch ${rowId(PAGE_SIZE + 1)}`,
    });
    await expect(first).toBeVisible();
    await expect(
      page.getByRole("row", { name: `Open payout batch ${rowId(TOTAL)}` }),
    ).toBeVisible();
    await expectNoSeriousA11yViolations(page, "/dashboard/payouts?page=2");

    await focusByTab(page, first);
    await page.keyboard.press("Enter");
    await waitForSoftNavigation(
      page,
      `/dashboard/payouts/${encodeURIComponent(rowId(PAGE_SIZE + 1))}`,
    );
    await expect(page.getByRole("heading", { level: 1 })).toContainText(
      rowId(PAGE_SIZE + 1),
    );
  });

  test("a page past the end serves the last page, not an empty table", async ({
    page,
  }) => {
    await page.goto("/dashboard/payouts?page=99");
    const pager = page.getByRole("navigation", {
      name: "payout batches pagination",
    });
    await expect(pager).toContainText("101 to 150 of 150 payout batches");
    await expect(pager.getByText("Page 2 of 2")).toBeVisible();
    await expect(
      page.getByRole("row", { name: `Open payout batch ${rowId(TOTAL)}` }),
    ).toBeVisible();
    await expect(page.getByText("No payout batches.")).toHaveCount(0);
  });
});

// #1223: the payout page's object tabs.
test.describe("Payout object tabs", () => {
  test("Resource JSON, Logs and Events for a batch, its events found by the batch id in their body", async ({
    page,
    request,
  }) => {
    const id = await createBatch(request, ["15.00"]);
    // A read through the recording proxy, so the Logs tab has a call.
    const read = await request.get(`${PROXY}/v1/payments/payouts/${id}`, {
      headers: await authed(request),
    });
    expect(read.status()).toBe(200);

    await page.goto(`/dashboard/payouts/${id}`);
    await page.getByRole("button", { name: "Process batch" }).click();
    await expect(
      page.getByRole("status", { name: "Action updates" }),
    ).toContainText("PAYMENT.PAYOUTSBATCH.PROCESSING");

    const tabs = page.getByRole("tablist", { name: "Payout views" });
    await tabs.getByRole("tab", { name: /^Resource JSON/ }).click();
    await waitForSoftNavigation(page, /\?tab=json$/);
    const json = page.getByRole("group", { name: "Payout batch JSON" });
    await expect(json).toContainText(`"payout_batch_id": "${id}"`);
    await expect(json).toContainText(`"batch_status": "PROCESSING"`);

    await tabs.getByRole("tab", { name: "Logs" }).click();
    await waitForSoftNavigation(page, /\?tab=logs$/);
    await expect(
      page.getByRole("link", {
        name: `/v1/payments/payouts/${id}`,
        exact: true,
      }),
    ).toHaveAttribute("href", /\/dashboard\/requests\?log=/);

    await tabs.getByRole("tab", { name: "Events" }).click();
    await waitForSoftNavigation(page, /\?tab=events$/);
    await expect(
      page.getByRole("link", { name: "PAYMENT.PAYOUTSBATCH.PROCESSING" }),
    ).toHaveAttribute("href", /^\/dashboard\/webhooks\?event=/);
    await expectNoSeriousA11yViolations(
      page,
      `/dashboard/payouts/${id}?tab=events`,
    );
  });

  test("a payout item's anchor still lands on the Overview, at its row", async ({
    page,
  }) => {
    // The object inspector opens a payout item as its batch page at the
    // item's row anchor (lib/inspect.ts). A short window, so the row starts
    // below the fold and only the anchor brings it into view.
    await page.setViewportSize({ width: 1280, height: 420 });
    const item = SAMPLE_PAYOUT_ITEMS.unclaimed;
    await page.goto(
      `/dashboard/payouts/${SAMPLE_PAYOUT_BATCHES.success}#${item}`,
    );
    await expect(
      page
        .getByRole("tablist", { name: "Payout views" })
        .getByRole("tab", { name: "Overview" }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(`[id="${item}"]`)).toBeInViewport();
  });
});
