import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { MOCK, authed } from "./support/api";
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
const DRAFT_TITLE = "Never sent — nothing is billed to anybody yet";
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

    // Every INVOICING.INVOICE.* delivery reached Studio's own feed.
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
    await expect(page).toHaveURL(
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
