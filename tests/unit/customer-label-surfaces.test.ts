/**
 * The customer a payment names outside the Payments list (#1003).
 *
 * An order Studio observed before a payer approved it stores `customer: ""`
 * and no `customerName` (lib/order-mapping.ts orderFromDetail). #552 made the
 * Payments list and the payment page say `unknown` for it through
 * `customerLabelFor`; the activity feed and the command palette's index kept
 * reading the raw field, so the feed's line was blank and the palette's line
 * started with a bare separator. Both now read the same label: the payer's
 * name, else their email, else `unknown`.
 *
 * Runs against a real SQLite file, so the assertion covers the whole path:
 * stored row → the reader each surface uses → the line it builds.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { loopbackRequest } from "../support/loopback-request";
import { ACTIVITY_FEED_MAX, getActivityItems } from "@/lib/activity";
import { fmtCurrency } from "@/lib/format";
import { insertPayment, setSyncMeta } from "@/lib/sync-store";
import { GET as searchGet } from "@/app/api/studio/search/route";
import type { Order } from "@/types";

tempDataDir("customer-label-surfaces", {
  environment: "offline",
  credentials: false,
});

function order(id: string, payer: Pick<Order, "customer" | "customerName">) {
  return {
    kind: "order",
    intent: "CAPTURE",
    id,
    status: "COMPLETED",
    amount: 42,
    currency: "USD",
    createdAt: "2026-08-01T09:00:00.000Z",
    ...payer,
  } satisfies Order;
}

/** One row per rung of the label: name, email, nothing at all. */
const CASES = [
  {
    case: "a payer with a name and an email",
    row: order("ORD-LABEL-NAMED", {
      customer: "ada@example.com",
      customerName: "Ada Lovelace",
    }),
    label: "Ada Lovelace",
  },
  {
    case: "a payer with only an email",
    row: order("ORD-LABEL-EMAIL", { customer: "grace@example.com" }),
    label: "grace@example.com",
  },
  {
    case: "boundary, no payer at all (seen before approval)",
    row: order("ORD-LABEL-NOBODY", { customer: "" }),
    label: "unknown",
  },
  {
    case: "boundary, an empty stored name and no email",
    row: order("ORD-LABEL-EMPTY-NAME", { customer: "", customerName: "" }),
    label: "unknown",
  },
] as const;

beforeAll(async () => {
  for (const { row } of CASES) await insertPayment(row, "proxy");
  // Both readers stand the sample set in until a transactions sync is
  // recorded, so the stored rows are only what they read once one is.
  await setSyncMeta("transactions", CASES.length);
});

describe("the activity feed's payment line", () => {
  it.each(CASES)("names $case as $label", async ({ row, label }) => {
    // The feed's whole window: the sidebar's six are the newest across
    // payments, deliveries and subscribers, and the offline seed's
    // deliveries are newer than these rows.
    const items = await getActivityItems(ACTIVITY_FEED_MAX);
    const item = items.find((i) => i.id === `payment-${row.id}`);

    expect(item?.sub).toBe(label);
  });
});

describe("the command palette's payment line", () => {
  it.each(CASES)("names $case as $label", async ({ row, label }) => {
    const res = await searchGet(loopbackRequest("/api/studio/search"));
    expect(res.status).toBe(200);
    const items = (await res.json()) as { id: string; sub: string }[];
    const item = items.find((i) => i.id === row.id);

    // The customer leads the line, so an empty one left it opening on " · ".
    expect(item?.sub).toBe(
      `${label} · ${fmtCurrency(row.amount, row.currency)} · ${row.status}`,
    );
  });
});
