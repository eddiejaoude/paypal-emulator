import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test, expect } from "./support/coverage-fixture";
import {
  expectNoSeriousA11yViolations,
  expectPageOutline,
} from "./support/axe";
import { focusByTab } from "./support/focus";
import { waitForSoftNavigation } from "./support/navigation";
import { UNKNOWN_PRICE_EXPLANATION } from "@/lib/format";
import { E2E_DATA_DIRS } from "./support/data-dirs.mjs";

/**
 * The buyer-approval page handling a REAL PayPal return (#68).
 *
 * Since #66 PayPal Emulator sends its own /approve route as the return_url/cancel_url.
 * In sandbox mode a real buyer approves on paypal.com and is redirected back
 * with PayPal's own query (subscription_id + ba_token, or token + PayerID).
 * The page classifies that return (lib/approval-return.ts), fetches the single
 * resource from PayPal (here the fake — GET /v1/billing/subscriptions/{id} /
 * GET /v2/checkout/orders/{id}), upserts it so the dashboard shows it, and
 * renders the real status in the emulator flow's card.
 *
 * Runs on the credentialed "sandbox" server, whose PayPal calls the fake
 * answers. The offline approval specs (approval-page / approval-modal) prove
 * the emulator flow is untouched.
 */

test.describe.configure({ mode: "serial" });

/** This server's shared-state file — dataSource lives here. */
const STATE_FILE = `${E2E_DATA_DIRS.sandbox}/state.json`;

let savedState: string | null = null;

test.beforeAll(() => {
  // A real return only happens when PayPal Emulator is NOT offline. The sandbox server
  // is non-offline whenever its data source is anything but "mock"; force it
  // to "real" so this file is order-independent (sandbox-mode.spec.ts walks
  // the source through "mock" and back), and restore it afterwards.
  try {
    savedState = readFileSync(STATE_FILE, "utf8");
  } catch {
    savedState = null;
  }
  const parsed = savedState ? JSON.parse(savedState) : { config: {} };
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(
    STATE_FILE,
    `${JSON.stringify({ ...parsed, dataSource: "real" }, null, 2)}\n`,
  );
});

test.afterAll(() => {
  // Restore what was there — or clear the file when we created it — so a
  // later spec sharing this server sees its pristine state.
  if (savedState !== null) writeFileSync(STATE_FILE, savedState);
  else rmSync(STATE_FILE, { force: true });
});

test.describe("Buyer approval — real PayPal return", () => {
  test("an approved subscription lands on the active-status card", async ({
    page,
  }) => {
    const id = "I-REALSUB0001";
    await page.goto(
      `/approve?subscription_id=${id}&ba_token=BA-XYZ&token=EC-1`,
    );

    // The real status, in the emulator flow's card.
    await expect(page.getByText(/Approved: status ACTIVE/)).toBeVisible();
    await expect(page.getByText(id)).toBeVisible();
    await expect(page.getByText("$29.00/period")).toBeVisible();
    await expectPageOutline(
      page,
      "approved subscription return",
      "Subscription approved at PayPal",
    );

    // Follow the card's OWN link rather than navigating by hand: that is what
    // proves the href resolves to a real route (a /dashboard/subscribers typo
    // passed a goto-based assertion but 404s a click), and that the fetched
    // subscription was upserted where that page reads from.
    await page.getByRole("link", { name: "Subscriptions" }).click();
    await waitForSoftNavigation(page, /\/dashboard\/subscriptions$/);
    await expect(page.getByText(id).first()).toBeVisible();
    await expect(
      page.getByText("real.subscriber@example.com").first(),
    ).toBeVisible();
  });

  test("an approved subscription nothing prices shows Unknown, never $0.00", async ({
    page,
  }) => {
    // No last payment, on a plan neither PayPal Emulator nor the fake holds (#881):
    // the approval is still stored, with its price unknown.
    const id = "I-TRIAL0001";
    await page.goto(
      `/approve?subscription_id=${id}&ba_token=BA-TRIAL&token=EC-TRIAL`,
    );
    await expect(page.getByText(/Approved: status ACTIVE/)).toBeVisible();
    await expect(page.getByText("Price unknown")).toBeVisible();
    await expect(page.getByText("$0.00")).toHaveCount(0);
    await expectNoSeriousA11yViolations(page, "approval card, price unknown");

    await page.getByRole("link", { name: "Subscriptions" }).click();
    const row = page.getByRole("row").filter({ hasText: id });
    const unknown = row.getByRole("button", { name: "Unknown" });
    await expect(unknown).toBeVisible();
    await expect(row.getByText("$0.00")).toHaveCount(0);
    await expectNoSeriousA11yViolations(
      page,
      "subscriptions, a row with its price unknown",
    );

    // Keyboard only: Tab reaches the cell, which opens the reason and ties it
    // to the button, and Escape closes it.
    await focusByTab(page, unknown);
    await expect(unknown).toBeFocused();
    await expect(unknown).toHaveAttribute("aria-expanded", "true");
    const panelId = await unknown.getAttribute("aria-describedby");
    await expect(page.locator(`[id="${panelId}"]`)).toHaveText(
      UNKNOWN_PRICE_EXPLANATION,
    );
    await page.keyboard.press("Escape");
    await expect(unknown).toHaveAttribute("aria-expanded", "false");
  });

  test("an approved order shows the real status and a capture CTA", async ({
    page,
  }) => {
    const id = "5O1REALORDER0001";
    await page.goto(`/approve?token=${id}&PayerID=REALPAYER99`);

    await expect(page.getByText(/Approved: status APPROVED/)).toBeVisible();
    await expect(page.getByText(id)).toBeVisible();
    await expect(page.getByText("$42.00")).toBeVisible();
    await expectPageOutline(
      page,
      "approved order return",
      "Payment approved at PayPal",
    );

    // A real sandbox return, not the emulator's simulation (#671).
    await expect(
      page.getByText("PayPal sandbox", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText(/Returned from PayPal's sandbox/),
    ).toBeVisible();
    await expect(page.getByText("Offline checkout")).toHaveCount(0);
    await expect(page.getByText(/Simulated buyer approval/)).toHaveCount(0);

    // The capture next step is offered — a CTA to the payment detail page
    // where the real capture action lives. (The payments list itself stays
    // sample-backed until a transactions sync, so the CTA, not the list, is
    // what proves the order was upserted and linked.)
    const cta = page.getByRole("link", { name: /Capture this order/ });
    await expect(cta).toBeVisible();
    await expect(cta).toHaveAttribute("href", `/dashboard/payments/${id}`);
  });

  test("a cancelled subscription return shows the cancelled state", async ({
    page,
  }) => {
    const id = "I-REALSUB0002";
    await page.goto(`/approve?cancelled=1&subscription_id=${id}&ba_token=BA-2`);

    await expect(page.getByText("Checkout cancelled")).toBeVisible();
    await expect(page.getByText(id)).toBeVisible();
    await expectPageOutline(
      page,
      "cancelled subscription return",
      "Checkout cancelled",
    );
    // A cancel is not an approval — no capture step is offered.
    await expect(
      page.getByRole("link", { name: /Capture this order/ }),
    ).toHaveCount(0);
  });

  test("a cancelled order return shows the cancelled state", async ({
    page,
  }) => {
    const id = "5O1REALORDER0002";
    await page.goto(`/approve?cancelled=1&token=${id}`);

    await expect(page.getByText("Checkout cancelled")).toBeVisible();
    await expect(page.getByText(id)).toBeVisible();
    await expectPageOutline(
      page,
      "cancelled order return",
      "Checkout cancelled",
    );
    // A cancel landing came back from PayPal too, so it is framed as one.
    await expect(
      page.getByText("PayPal sandbox", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Offline checkout")).toHaveCount(0);
  });

  test("a cancel landing PayPal stripped of its ids still has its outline", async ({
    page,
  }) => {
    await page.goto("/approve?cancelled=1");
    await expect(page.getByText(/The buyer cancelled at PayPal/)).toBeVisible();
    await expectPageOutline(page, "bare cancel landing", "Checkout cancelled");
    // Classified real-cancelled, so it wears the sandbox chrome too (#671).
    await expect(
      page.getByText("PayPal sandbox", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Offline checkout")).toHaveCount(0);
  });
});
