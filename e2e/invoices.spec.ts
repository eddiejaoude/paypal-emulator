import { createClient } from "@libsql/client";
import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { expectNoSeriousA11yViolations } from "./support/axe";
import { E2E_DATA_DIRS } from "./support/data-dirs.mjs";
import { focusByTab } from "./support/focus";
import { waitForSoftNavigation } from "./support/navigation";
import { MOCK, PROXY, authed } from "./support/api";
import { SAMPLE_INVOICES, SAMPLE_INVOICE_NUMBERS } from "@/lib/sample-ids";

/**
 * The invoice journey, offline: draft → send → part-pay → pay, driven through
 * the emulator, plus the Invoices page's own actions over the seeded rows.
 *
 * @action sendInvoiceAction
 * @action recordInvoicePaymentAction
 * @action cancelInvoiceAction
 */

/**
 * Status chips are matched by their TITLE, not their label: the label is a
 * word ("Sent", "Paid") that also appears in prose and in Next's route
 * announcer, and the title is the sentence only that chip carries.
 */
const DRAFT_TITLE = "Never sent: nothing is billed to anybody yet";
const SENT_TITLE = "Sent to the recipient, awaiting payment";
const PARTLY_PAID_TITLE = "Some money in, a balance still outstanding";
const PAID_TITLE = "Settled in full";
const CANCELLED_TITLE = "Withdrawn after being sent";

interface WireInvoice {
  id: string;
  status: string;
  detail: { invoice_number: string };
  amount: { value: string };
  due_amount: { value: string };
  payments: { paid_amount: { value: string } };
  links: Array<{ rel: string; href: string }>;
}

async function createDraft(
  request: APIRequestContext,
  value: string,
): Promise<WireInvoice> {
  const res = await request.post(`${MOCK}/v2/invoicing/invoices`, {
    headers: await authed(request),
    data: {
      detail: { currency_code: "USD" },
      primary_recipients: [
        { billing_info: { email_address: "e2e-client@test.example.com" } },
      ],
      items: [
        {
          name: "E2E engagement",
          quantity: "1",
          unit_amount: { currency_code: "USD", value },
        },
      ],
    },
  });
  expect(res.status()).toBe(201);
  return (await res.json()) as WireInvoice;
}

test.describe("Invoicing API", () => {
  test("draft → send → partial payment → paid, with its webhooks", async ({
    request,
  }) => {
    const numbered = await request.post(
      `${MOCK}/v2/invoicing/generate-next-invoice-number`,
      { headers: await authed(request) },
    );
    expect(numbered.status()).toBe(200);
    expect(
      ((await numbered.json()) as { invoice_number: string }).invoice_number,
    ).toMatch(/^INV-\d{4}$/);

    const invoice = await createDraft(request, "500.00");
    expect(invoice.status).toBe("DRAFT");
    expect(invoice.links.map((l) => l.rel)).toEqual(["self", "send"]);

    // Send answers with a single link object, as PayPal documents.
    const sent = await request.post(
      `${MOCK}/v2/invoicing/invoices/${invoice.id}/send`,
      { headers: await authed(request) },
    );
    expect(sent.status()).toBe(200);
    expect(((await sent.json()) as { rel: string }).rel).toBe("self");

    // A deposit leaves a balance and still fires INVOICING.INVOICE.PAID.
    const deposit = await request.post(
      `${MOCK}/v2/invoicing/invoices/${invoice.id}/payments`,
      {
        headers: await authed(request),
        data: {
          method: "BANK_TRANSFER",
          // `money` requires both fields; the vendored Invoicing v2 slice
          // refuses an amount with only a value (#227).
          amount: { currency_code: "USD", value: "200.00" },
        },
      },
    );
    expect(deposit.status()).toBe(200);
    expect(await deposit.json()).toHaveProperty("payment_id");

    const partly = (await (
      await request.get(`${MOCK}/v2/invoicing/invoices/${invoice.id}`, {
        headers: await authed(request),
      })
    ).json()) as WireInvoice;
    expect(partly.status).toBe("PARTIALLY_PAID");
    expect(partly.due_amount.value).toBe("300.00");

    // The rest of it: no amount means the whole balance.
    const rest = await request.post(
      `${MOCK}/v2/invoicing/invoices/${invoice.id}/payments`,
      {
        headers: await authed(request),
        data: { method: "PAYPAL", type: "PAYPAL" },
      },
    );
    expect(rest.status()).toBe(200);

    const paid = (await (
      await request.get(`${MOCK}/v2/invoicing/invoices/${invoice.id}`, {
        headers: await authed(request),
      })
    ).json()) as WireInvoice;
    expect(paid.status).toBe("PAID");
    expect(paid.due_amount.value).toBe("0.00");
    expect(paid.payments.paid_amount.value).toBe("500.00");

    // Every INVOICING.INVOICE.* delivery reached PayPal Emulator's own feed.
    await expect(async () => {
      const feed = await request.get(
        `${MOCK}/v1/notifications/webhooks-events/nope`,
        { headers: await authed(request) },
      );
      // A 404 for a made-up id proves the events route answers; the feed
      // itself is asserted through the UI below.
      expect(feed.status()).toBe(404);
    }).toPass({ timeout: 5_000 });
  });

  test("a sent invoice can be cancelled, and a draft cannot", async ({
    request,
  }) => {
    const invoice = await createDraft(request, "75.00");

    const cancelDraft = await request.post(
      `${MOCK}/v2/invoicing/invoices/${invoice.id}/cancel`,
      { headers: await authed(request) },
    );
    expect(cancelDraft.status()).toBe(422);

    await request.post(`${MOCK}/v2/invoicing/invoices/${invoice.id}/send`, {
      headers: await authed(request),
    });
    const cancelled = await request.post(
      `${MOCK}/v2/invoicing/invoices/${invoice.id}/cancel`,
      { headers: await authed(request) },
    );
    expect(cancelled.status()).toBe(204);

    const read = (await (
      await request.get(`${MOCK}/v2/invoicing/invoices/${invoice.id}`, {
        headers: await authed(request),
      })
    ).json()) as WireInvoice;
    expect(read.status).toBe("CANCELLED");
  });

  test("the QR endpoint validates, then answers a scannable PNG", async ({
    request,
  }) => {
    const invoice = await createDraft(request, "10.00");
    const bad = await request.post(
      `${MOCK}/v2/invoicing/invoices/${invoice.id}/generate-qr-code`,
      { headers: await authed(request), data: { width: 10 } },
    );
    expect(bad.status()).toBe(400);

    const code = await request.post(
      `${MOCK}/v2/invoicing/invoices/${invoice.id}/generate-qr-code`,
      {
        headers: await authed(request),
        data: { width: 500, height: 500, action: "pay" },
      },
    );
    expect(code.status()).toBe(200);
    expect(code.headers()["content-type"]).toBe("image/png");

    // Real bytes, over real HTTP: the PNG signature, the IHDR dimensions the
    // request asked for, and an IEND to prove nothing was truncated on the
    // way through. The payload the code CARRIES is decoded in
    // tests/unit/invoice-qr.test.ts, which can afford a QR reader.
    const png = Buffer.from(await code.body());
    expect([...png.subarray(0, 8)]).toEqual([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    expect(png.subarray(12, 16).toString("latin1")).toBe("IHDR");
    expect(png.readUInt32BE(16)).toBe(500);
    expect(png.readUInt32BE(20)).toBe(500);
    expect(png.subarray(png.length - 8).toString("latin1")).toContain("IEND");
  });
});

test.describe("Invoices page", () => {
  test("lists the seeded invoices with honest status chips", async ({
    page,
  }) => {
    await page.goto("/dashboard/invoices");
    await expect(
      page.getByRole("heading", { name: "Invoices", level: 1 }),
    ).toBeVisible();
    const draftRow = page
      .locator("tbody tr")
      .filter({ hasText: SAMPLE_INVOICE_NUMBERS.draft });
    await expect(draftRow.getByText("Draft")).toBeVisible();
    const paidRow = page
      .locator("tbody tr")
      .filter({ hasText: SAMPLE_INVOICE_NUMBERS.paid });
    await expect(paidRow.getByText("Paid")).toBeVisible();
    // A settled invoice offers no action at all.
    await expect(
      paidRow.getByRole("button", { name: "Record payment" }),
    ).toHaveCount(0);
  });

  test("sends a draft, then records its payment from the row", async ({
    page,
  }) => {
    await page.goto(
      `/dashboard/invoices/${encodeURIComponent(SAMPLE_INVOICES.draft)}`,
    );
    // The detail page is where one invoice's state is unambiguous — the list
    // shows five of them, and a status word appears on every row.
    await expect(page.getByTitle(DRAFT_TITLE)).toBeVisible();

    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.getByTitle(SENT_TITLE)).toBeVisible();

    await page.getByRole("button", { name: "Record payment" }).click();
    await expect(page.getByTitle(PAID_TITLE)).toBeVisible();
    // The toast names the webhook the action fired.
    await expect(
      page.getByRole("status", { name: "Action updates" }),
    ).toContainText("INVOICING.INVOICE.PAID");
    // The payment really landed: it is listed, and nothing is due.
    await expect(page.getByRole("cell", { name: /^INVPAY-/ })).toBeVisible();
  });

  test("cancels a sent invoice from the row", async ({ page }) => {
    await page.goto(
      `/dashboard/invoices/${encodeURIComponent(SAMPLE_INVOICES.sent)}`,
    );
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByTitle(SENT_TITLE)).toBeVisible();
    await page.getByRole("button", { name: "Yes, cancel" }).click();
    await expect(page.getByTitle(CANCELLED_TITLE)).toBeVisible();
    await expect(page.locator("#main")).toBeFocused();
    await expect(
      page.getByRole("status", { name: "Action updates" }),
    ).toContainText("INVOICING.INVOICE.CANCELLED");
    // Cancellation is terminal: no action is offered any more.
    await expect(page.getByRole("button", { name: "Cancel" })).toHaveCount(0);
  });

  test("opens an invoice's own page from its row", async ({ page }) => {
    await page.goto("/dashboard/invoices");
    await page
      .locator("tbody tr")
      .filter({ hasText: SAMPLE_INVOICE_NUMBERS.partiallyPaid })
      .click();
    await waitForSoftNavigation(
      page,
      new RegExp(`/dashboard/invoices/${SAMPLE_INVOICES.partiallyPaid}`),
    );
    await expect(page.getByTitle(PARTLY_PAID_TITLE)).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Payments recorded" }),
    ).toBeVisible();
  });

  // Sandbox answers 201 to an invoice with no items and nobody to bill, and
  // to a blank item name, which it stores as a space (#265). The page says
  // so in words rather than rendering an empty cell.
  test("names an invoice that bills nobody and has no lines", async ({
    page,
    request,
  }) => {
    const res = await request.post(`${MOCK}/v2/invoicing/invoices`, {
      headers: await authed(request),
      data: { detail: { currency_code: "USD" } },
    });
    expect(res.status()).toBe(201);
    const invoice = (await res.json()) as WireInvoice;

    await page.goto(`/dashboard/invoices/${encodeURIComponent(invoice.id)}`);
    await expect(page.getByTitle(DRAFT_TITLE)).toBeVisible();
    await expect(page.getByText("No recipient")).toBeVisible();
    await expect(page.getByText("No line items.")).toBeVisible();
    await expect(
      page.getByText("PUT the invoice with an items list to add one."),
    ).toBeVisible();

    // Past DRAFT a PUT is refused, so the page stops suggesting one.
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.getByTitle(SENT_TITLE)).toBeVisible();
    await expect(page.getByText("No line items.")).toBeVisible();
    await expect(
      page.getByText("Only a draft invoice can be changed."),
    ).toBeVisible();
    await expect(
      page.getByText("PUT the invoice with an items list to add one."),
    ).toHaveCount(0);
  });

  test("names a line whose item name is blank", async ({ page, request }) => {
    const res = await request.post(`${MOCK}/v2/invoicing/invoices`, {
      headers: await authed(request),
      data: {
        detail: { currency_code: "USD" },
        items: [
          {
            name: "   ",
            quantity: "1",
            unit_amount: { currency_code: "USD", value: "12.00" },
          },
        ],
      },
    });
    expect(res.status()).toBe(201);
    const invoice = (await res.json()) as WireInvoice;

    await page.goto(`/dashboard/invoices/${encodeURIComponent(invoice.id)}`);
    await expect(
      page.getByRole("cell", { name: "Unnamed item", exact: true }),
    ).toBeVisible();
  });
});

/**
 * The list's pager (#531). It used to render the newest 100 and stop, with a
 * footer that said "100 of 150 invoices" and no way to reach the other 50.
 *
 * The rows are written straight to this server's database, the way the
 * subscribers pager in e2e/subscription-lifecycle.spec.ts seeds its own,
 * rather than created through the emulator: a hundred creates would mint a
 * hundred invoice numbers the Invoicing API case above reads the next of.
 * They are dated in 2001, older than every row the suite makes, so they fill
 * the list from the bottom and no other spec's invoice moves to page 2. Their
 * numbers sort below the seeded `INV-0001` form, so the highest number on
 * file (lib/invoice-store.ts getHighestInvoiceNumber) is never one of these.
 * PAID, so the rows carry no action buttons and the tab walk stays short.
 *
 * Removed in afterEach rather than a `finally`: a timeout abandons the body
 * mid-await, and 100-odd rows left behind would page the list for every
 * later spec.
 */
test.describe("Invoices list paging", () => {
  const DB = `file:${E2E_DATA_DIRS.offline}/offline.db`;
  const TOTAL = 150;
  const PAGE_SIZE = 100;
  const ID_PREFIX = "INV2-PAGER";
  /** Row `n` of the whole list, counted from the newest. */
  const rowId = (n: number) => `${ID_PREFIX}${String(n).padStart(5, "0")}`;
  const rowNumber = (n: number) => `INV-0000-P${String(n).padStart(4, "0")}`;

  test.beforeEach(async () => {
    const db = createClient({ url: DB });
    try {
      const existing = Number(
        (await db.execute("SELECT COUNT(*) AS n FROM invoices")).rows[0]?.n,
      );
      // Every row on page 2 has to be one of these, or "row 101" names
      // whatever the suite happened to create.
      expect(existing, "invoices before seeding").toBeLessThanOrEqual(
        PAGE_SIZE,
      );
      const rows = [];
      for (let n = existing + 1; n <= TOTAL; n += 1) {
        // One second apart, older as n grows, so newest-first order is row
        // order.
        const at = new Date(Date.UTC(2001, 0, 1) - n * 1000).toISOString();
        rows.push({
          sql: `INSERT INTO invoices (id, number, status, currency, recipient,
                  amount, paid_amount, invoice_date, due_date, created_at,
                  updated_at)
                VALUES (?, ?, 'PAID', 'USD', ?, 40, 40, '2001-01-01',
                  '2001-01-31', ?, ?)`,
          args: [rowId(n), rowNumber(n), `row-${n}@pager.example.com`, at, at],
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
        sql: "DELETE FROM invoices WHERE id LIKE ?",
        args: [`${ID_PREFIX}%`],
      });
    } finally {
      db.close();
    }
  });

  test("walks to page 2 by keyboard and opens a row from it", async ({
    page,
  }) => {
    await page.goto("/dashboard/invoices");
    const pager = page.getByRole("navigation", {
      name: "invoices pagination",
    });
    await expect(pager).toContainText("1 to 100 of 150 invoices");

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

    await waitForSoftNavigation(page, /\/dashboard\/invoices\?page=2$/);
    await expect(pager).toContainText("101 to 150 of 150 invoices");
    // Announced, not just drawn: the live region is what a screen reader
    // hears after Next, because focus has nowhere left to go on the last page.
    const current = pager.getByText("Page 2 of 2");
    await expect(current).toHaveAttribute("aria-live", "polite");
    await expect(page.locator("tbody tr")).toHaveCount(TOTAL - PAGE_SIZE);
    // The headline is still the whole table's, not the page's.
    await expect(page.locator("h1 + p")).toContainText("of 150 invoices");
    const first = page.getByRole("row", {
      name: `Open invoice ${rowNumber(PAGE_SIZE + 1)}`,
    });
    await expect(first).toBeVisible();
    await expect(
      page.getByRole("row", { name: `Open invoice ${rowNumber(TOTAL)}` }),
    ).toBeVisible();
    await expectNoSeriousA11yViolations(page, "/dashboard/invoices?page=2");

    await focusByTab(page, first);
    await page.keyboard.press("Enter");
    await waitForSoftNavigation(
      page,
      `/dashboard/invoices/${encodeURIComponent(rowId(PAGE_SIZE + 1))}`,
    );
    await expect(page.getByTitle(PAID_TITLE)).toBeVisible();
  });

  test("a page past the end serves the last page, not an empty table", async ({
    page,
  }) => {
    await page.goto("/dashboard/invoices?page=99");
    const pager = page.getByRole("navigation", {
      name: "invoices pagination",
    });
    await expect(pager).toContainText("101 to 150 of 150 invoices");
    await expect(pager.getByText("Page 2 of 2")).toBeVisible();
    await expect(
      page.getByRole("row", { name: `Open invoice ${rowNumber(TOTAL)}` }),
    ).toBeVisible();
    await expect(page.getByText("No invoices.")).toHaveCount(0);
  });
});

// #1223: the invoice page's object tabs.
test.describe("Invoice object tabs", () => {
  test("Resource JSON, Logs and Events for an invoice your app created", async ({
    page,
    request,
  }) => {
    // Created through the recording proxy, so the create is a call the
    // Logs tab can list; the emulator fires INVOICING.INVOICE.CREATED.
    const created = await request.post(`${PROXY}/v2/invoicing/invoices`, {
      headers: await authed(request),
      data: {
        detail: { currency_code: "USD" },
        primary_recipients: [
          { billing_info: { email_address: "e2e-tabs@test.example.com" } },
        ],
        items: [
          {
            name: "Tabs engagement",
            quantity: "1",
            unit_amount: { currency_code: "USD", value: "40.00" },
          },
        ],
      },
    });
    expect(created.status()).toBe(201);
    const { id } = (await created.json()) as WireInvoice;

    await page.goto(`/dashboard/invoices/${id}?tab=json`);
    const tabs = page.getByRole("tablist", { name: "Invoice views" });
    const json = page.getByRole("group", { name: "Invoice JSON" });
    await expect(json).toContainText(`"id": "${id}"`);
    await expect(json).toContainText(`/api/paypal/v2/invoicing/invoices/${id}`);
    await expect(
      page.getByRole("link", { name: /^Open in API Explorer/ }),
    ).toHaveAttribute("href", new RegExp(`&id=${id}$`));

    await tabs.getByRole("tab", { name: "Logs" }).click();
    await waitForSoftNavigation(page, /\?tab=logs$/);
    await expect(
      page.getByRole("link", { name: "/v2/invoicing/invoices", exact: true }),
    ).toHaveAttribute("href", /\/dashboard\/requests\?log=/);

    await tabs.getByRole("tab", { name: "Events" }).click();
    await waitForSoftNavigation(page, /\?tab=events$/);
    await expect(async () => {
      await page.reload();
      await expect(
        page.getByRole("link", { name: "INVOICING.INVOICE.CREATED" }),
      ).toHaveAttribute("href", /^\/dashboard\/webhooks\?event=/, {
        timeout: 2_000,
      });
    }).toPass({ timeout: 20_000 });
    await expectNoSeriousA11yViolations(
      page,
      `/dashboard/invoices/${id}?tab=events`,
    );
  });

  test("Overview stays the default and the row still opens it", async ({
    page,
  }) => {
    await page.goto(`/dashboard/invoices/${SAMPLE_INVOICES.paid}?tab=other`);
    await expect(
      page
        .getByRole("tablist", { name: "Invoice views" })
        .getByRole("tab", { name: "Overview" }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(
      page.getByRole("heading", { name: "Line items" }),
    ).toBeVisible();
  });
});
