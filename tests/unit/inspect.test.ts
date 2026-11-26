/**
 * The object inspector (#1223): what one pasted id resolves to, offline, on
 * the real seed, and what `/dashboard/inspect/<id>` renders or redirects to
 * for each answer.
 *
 * Real SQLite in a temp dir, the real offline seed, nothing mocked.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import {
  SAMPLE_CAPTURES,
  SAMPLE_DISPUTES,
  SAMPLE_EVENTS,
  SAMPLE_INVOICES,
  SAMPLE_ORDERS,
  SAMPLE_PAYOUT_BATCHES,
  SAMPLE_PAYOUT_ITEMS,
  SAMPLE_SUBSCRIBERS,
} from "@/lib/sample-ids";
import type * as ApiLogStoreModule from "@/lib/api-log-store";
import type * as InspectModule from "@/lib/inspect";
import type * as PageModule from "@/app/dashboard/inspect/[id]/page";
import type * as SyncStoreModule from "@/lib/sync-store";
import type * as WebhookStoreModule from "@/lib/webhook-store";

tempDataDir("inspect", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let logs: typeof ApiLogStoreModule;
let inspect: typeof InspectModule;
let page: typeof PageModule;
let store: typeof SyncStoreModule;
let webhooks: typeof WebhookStoreModule;

beforeAll(async () => {
  // Deferred so PAYPAL_EMULATOR_DATA_DIR is set before any of these first
  // reads it, the pattern tests/support/temp-data-dir.ts documents.
  logs = await import("@/lib/api-log-store");
  inspect = await import("@/lib/inspect");
  page = await import("@/app/dashboard/inspect/[id]/page");
  store = await import("@/lib/sync-store");
  webhooks = await import("@/lib/webhook-store");
  const { seedOfflineData } = await import("@/lib/emulator/seed");
  await seedOfflineData("manual");
});

/** The one match an id resolves to, or a failure naming what came back. */
async function onlyMatch(id: string) {
  const result = await inspect.inspectId(id);
  if (result.kind !== "found") throw new Error(`${id}: ${result.kind}`);
  expect(result.matches, id).toHaveLength(1);
  const [match] = result.matches;
  if (!match) throw new Error(`${id}: no match`);
  return match;
}

/** One recorded call, as the proxy stores it. */
function record(id: string, path: string, requestBody = "") {
  return logs.addApiLog({
    id,
    method: requestBody ? "POST" : "GET",
    path,
    status: 200,
    durationMs: 5,
    target: "emulator",
    requestHeaders: {},
    requestBody,
    responseBody: "{}",
    createdAt: "2026-06-01T00:00:00.000Z",
  });
}

/** What the page does for an id: the redirect it throws, or its markup. */
async function visit(
  id: string,
): Promise<{ redirect?: string; html?: string }> {
  try {
    const element = await page.default({ params: Promise.resolve({ id }) });
    return { html: renderToStaticMarkup(element) };
  } catch (error) {
    // next/navigation's redirect() throws an error whose digest carries
    // the target: NEXT_REDIRECT;<type>;<url>;<status>;
    const digest =
      error && typeof error === "object" && "digest" in error
        ? error.digest
        : undefined;
    if (typeof digest === "string" && digest.startsWith("NEXT_REDIRECT")) {
      return { redirect: digest.split(";")[2] };
    }
    throw error;
  }
}

describe("one record with the id", () => {
  it("an order opens its payment page on the Resource JSON tab", async () => {
    expect(await onlyMatch(SAMPLE_ORDERS.chenCaptured)).toMatchObject({
      label: "Payment (order)",
      href: `/dashboard/payments/${SAMPLE_ORDERS.chenCaptured}?tab=json`,
    });
    expect(await visit(SAMPLE_ORDERS.chenCaptured)).toEqual({
      redirect: `/dashboard/payments/${SAMPLE_ORDERS.chenCaptured}?tab=json`,
    });
  });

  it("a capture the emulator answers for opens the order it belongs to", async () => {
    expect(await onlyMatch(SAMPLE_CAPTURES.chenCaptured)).toMatchObject({
      label: "Capture",
      href: `/dashboard/payments/${SAMPLE_ORDERS.chenCaptured}?tab=json`,
    });
  });

  it("each other kind opens its own page", async () => {
    expect(await onlyMatch(SAMPLE_SUBSCRIBERS.chen)).toMatchObject({
      label: "Subscription",
      href: `/dashboard/subscriptions/${SAMPLE_SUBSCRIBERS.chen}?tab=json`,
    });
    expect(await onlyMatch(SAMPLE_INVOICES.paid)).toMatchObject({
      label: "Invoice",
      href: `/dashboard/invoices/${SAMPLE_INVOICES.paid}?tab=json`,
    });
    expect(await onlyMatch(SAMPLE_PAYOUT_BATCHES.success)).toMatchObject({
      label: "Payout batch",
      href: `/dashboard/payouts/${SAMPLE_PAYOUT_BATCHES.success}?tab=json`,
    });
    expect(await onlyMatch(SAMPLE_PAYOUT_ITEMS.pendingFirst)).toMatchObject({
      label: "Payout item",
      href: `/dashboard/payouts/${SAMPLE_PAYOUT_BATCHES.pending}#${SAMPLE_PAYOUT_ITEMS.pendingFirst}`,
    });
    expect(await onlyMatch(SAMPLE_EVENTS.captureCompleted)).toMatchObject({
      label: "Webhook delivery",
      href: `/dashboard/webhooks?event=${SAMPLE_EVENTS.captureCompleted}`,
    });
    const dispute = await onlyMatch(Object.values(SAMPLE_DISPUTES)[0] ?? "");
    expect(dispute.label).toBe("Dispute");
    expect(dispute.href).toMatch(/^\/dashboard\/payments\/ORD-/);
  });

  it("a webhook delivery is found by PayPal's event id too", async () => {
    await webhooks.addEvent({
      id: "TRANSMISSION-INSPECT-1",
      type: "PAYMENT.CAPTURE.COMPLETED",
      receivedAt: "2026-06-01T00:00:00.000Z",
      headers: {},
      rawBody: JSON.stringify({
        id: "WH-INSPECT-EVENT-1",
        event_type: "PAYMENT.CAPTURE.COMPLETED",
        resource: { id: "CAP-INSPECT-ONLY" },
      }),
      forwarded: false,
      attempts: [],
      verification: "verified",
    });
    expect(await onlyMatch("WH-INSPECT-EVENT-1")).toMatchObject({
      label: "Webhook delivery",
      href: "/dashboard/webhooks?event=TRANSMISSION-INSPECT-1",
    });
  });

  it("an id only the request log knows opens the calls that named it", async () => {
    await record(
      "req-inspect-auth",
      "/v2/payments/authorizations/AUTH-LOGONLY1",
    );
    expect(await onlyMatch("AUTH-LOGONLY1")).toMatchObject({
      label: "Authorization in recorded calls",
      href: "/dashboard/requests?resource=AUTH-LOGONLY1&kind=authorization",
    });
  });
});

describe("several records with the id", () => {
  it("lists each kind, and the page links to each", async () => {
    // A subscription that happens to carry an invoice's id: an id string is
    // only unique within a kind.
    await store.upsertSubscriber({
      id: SAMPLE_INVOICES.sent,
      planId: "P-BASE",
      planName: "Base",
      email: "shared-id@example.com",
      status: "ACTIVE",
      nextBillingDate: "2026-07-01",
      price: { amount: 9, currency: "USD" },
      createdAt: "2026-06-01T00:00:00.000Z",
    });
    const result = await inspect.inspectId(SAMPLE_INVOICES.sent);
    expect(result.kind).toBe("found");
    if (result.kind !== "found") return;
    expect(result.matches.map((m) => m.label)).toEqual([
      "Subscription",
      "Invoice",
    ]);

    const { html } = await visit(SAMPLE_INVOICES.sent);
    expect(html).toContain("2 records have this id");
    expect(html).toContain(
      `href="/dashboard/subscriptions/${SAMPLE_INVOICES.sent}?tab=json"`,
    );
    expect(html).toContain(
      `href="/dashboard/invoices/${SAMPLE_INVOICES.sent}?tab=json"`,
    );
  });
});

describe("no record with the id", () => {
  it("says so, with the recorded calls that mention it", async () => {
    await record(
      "req-inspect-mention",
      "/v2/checkout/orders",
      JSON.stringify({ custom_id: "MENTIONED-ONLY-1" }),
    );
    const result = await inspect.inspectId("MENTIONED-ONLY-1");
    expect(result).toMatchObject({ kind: "none", mentionTotal: 1 });
    if (result.kind !== "none") return;
    expect(result.mentions.map((m) => m.id)).toEqual(["req-inspect-mention"]);

    const { html } = await visit("MENTIONED-ONLY-1");
    expect(html).toContain("No record has the id MENTIONED-ONLY-1");
    expect(html).toContain("Open the call that mentions this id");
  });

  it("says so with no calls to list", async () => {
    expect(await inspect.inspectId("NOBODY-HAS-THIS")).toEqual({
      kind: "none",
      mentions: [],
      mentionTotal: 0,
    });
    const { html } = await visit("NOBODY-HAS-THIS");
    expect(html).toContain("No record has the id NOBODY-HAS-THIS");
    expect(html).toContain("No recorded call mentions this id.");
  });

  it("refuses an id the pattern does not admit, and the page says what an id is", async () => {
    // Next decodes the segment before the page sees it, so `..%2Fx` in the
    // URL arrives as `../x`; the page names it as it arrived.
    const { html } = await visit("../x");
    expect(html).toContain("No record has the id ../x");
    expect(html).toContain("letters, digits, hyphens and underscores");
    expect(html).not.toContain("Recorded calls that mention it");
  });
});
