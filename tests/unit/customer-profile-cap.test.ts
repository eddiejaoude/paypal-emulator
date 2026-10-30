/**
 * The customer profile lists a recent history and says so.
 *
 * Its two reads are capped (tests/unit/bounded-reads.test.ts), which makes
 * every figure beside the tables a claim about rows the page never loaded:
 * spend, completed payments, subscription counts, and "first seen" — the
 * OLDEST row, the first thing a newest-first cap drops. So this renders the
 * page over a buyer with more history than the cap and reads the numbers
 * back out of the markup.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { tempDataDir } from "../support/temp-data-dir";
import type { PaymentTransaction, Subscriber } from "@/types";

tempDataDir("customer-cap", { environment: "offline", credentials: false });

/** Comfortably past CUSTOMER_HISTORY_LIMIT (50) on both tables. */
const REPEAT_EMAIL = "repeat.buyer@example.com";
const REPEAT_PAYMENTS = 60;
const REPEAT_SUBSCRIPTIONS = 55;
/** …and one buyer who fits inside the cap. */
const SMALL_EMAIL = "one.off@example.com";
const SMALL_PAYMENTS = 2;

function payment(email: string, n: number, day: Date): PaymentTransaction {
  const id = `TXN-${email.slice(0, 3)}-${String(n).padStart(3, "0")}`;
  return {
    kind: "transaction",
    id,
    transactionId: id,
    status: "COMPLETED",
    amount: 10,
    currency: "USD",
    customer: email,
    createdAt: day.toISOString(),
  };
}

function subscription(n: number): Subscriber {
  return {
    id: `I-SUB-${n}`,
    planId: "P-1",
    planName: "Pro",
    email: REPEAT_EMAIL,
    // One live subscription among a long tail of lapsed ones: the tallies
    // beside the table have to find it wherever the cap lands.
    status: n === REPEAT_SUBSCRIPTIONS - 1 ? "ACTIVE" : "CANCELLED",
    nextBillingDate: "—",
    price: { amount: 29, currency: "USD" },
    createdAt: new Date(Date.UTC(2026, 1, n + 1)).toISOString(),
  };
}

let repeatHtml = "";
let smallHtml = "";

beforeAll(async () => {
  // Imported here, not at the top, so PAYPAL_EMULATOR_DATA_DIR is set before lib/db
  // first reads it. Belt and braces since #285: lib/db resolves the data
  // directory per use, so a static import would find the temp dir too.
  const store = await import("@/lib/sync-store");
  const page = await import("@/app/dashboard/customers/[slug]/page");

  await store.replacePayments(
    [
      ...Array.from({ length: REPEAT_PAYMENTS }, (_, n) =>
        payment(REPEAT_EMAIL, n, new Date(Date.UTC(2026, 0, n + 1))),
      ),
      ...Array.from({ length: SMALL_PAYMENTS }, (_, n) =>
        payment(SMALL_EMAIL, n, new Date(Date.UTC(2026, 4, n + 1))),
      ),
    ],
    "reporting",
    ["reporting"],
  );
  await store.setSyncMeta("transactions", REPEAT_PAYMENTS + SMALL_PAYMENTS);
  for (let n = 0; n < REPEAT_SUBSCRIPTIONS; n += 1) {
    await store.upsertSubscriber(subscription(n));
  }

  const render = async (email: string): Promise<string> =>
    renderToStaticMarkup(
      await page.default({
        params: Promise.resolve({ slug: email }),
        searchParams: Promise.resolve({}),
      }),
    );
  repeatHtml = await render(REPEAT_EMAIL);
  smallHtml = await render(SMALL_EMAIL);
});

describe("a history longer than the cap", () => {
  it("names both tables as partial views", () => {
    expect(repeatHtml).toContain(
      `Showing the 50 most recent of ${REPEAT_PAYMENTS} payments`,
    );
    expect(repeatHtml).toContain(
      `Showing the 50 most recent of ${REPEAT_SUBSCRIPTIONS} subscriptions`,
    );
  });

  it("counts the whole history, not the rows it listed", () => {
    // 60 × $10 completed, none of it lost to the 50-row cap.
    expect(repeatHtml).toContain("$600.00");
    expect(repeatHtml).toContain(`${REPEAT_PAYMENTS} completed payments`);
    expect(repeatHtml).toContain("1 active");
    // The oldest payment is row 60 of 60 — outside the listed page.
    expect(repeatHtml).toContain("first seen Jan 1, 2026");
    expect(repeatHtml).toContain("Customer since Jan 1, 2026");
  });
});

describe("a history that fits", () => {
  it("just states the count", () => {
    expect(smallHtml).toContain(`${SMALL_PAYMENTS} payments`);
    expect(smallHtml).not.toContain("most recent of");
  });
});
