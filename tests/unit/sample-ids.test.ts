/**
 * lib/sample-ids.ts is the only place a sample identifier may be spelled.
 *
 * The sample dataset is one story told by five modules and asserted on by both
 * test suites, and it only holds together while they agree on the ids: a
 * dispute names a capture, a webhook references an order, a subscriber carries
 * a plan, and the buyer on the dispute is the buyer who owns the payment. When
 * every module spelled those strings itself the agreement was invisible, and
 * #25 measured the result — the same ids in four lib modules and ten specs.
 *
 * So this file is a fence, not an example: it walks the source tree and fails
 * with a printed offender list if any sample id or email appears as a literal
 * anywhere but in lib/sample-ids.ts. Renaming a sample order then means
 * editing one constant, and the seeder, the fallback, the specs and the unit
 * tests move with it.
 *
 * Comments are stripped before the scan. Prose that says "the seeded MOCK-RCV-*
 * rows" is documentation, not a coupling — the fence is about the values the
 * code compiles.
 *
 * The second half checks the fence guards something true: it seeds a real
 * SQLite database and reads back what landed, so the constants are the ids the
 * store actually holds rather than a list that agrees only with itself. The
 * third block reads that same seed back through the emulator's router, where
 * the ids have to agree across two endpoints rather than one table: the plan
 * list filtered by product, and the product list.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { EmulatorRequestOptions } from "@/lib/emulator/handlers";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type { EmulatorResponse } from "@/lib/emulator/wire";
import {
  MOCK_EVENT_ID_PREFIX,
  MOCK_REQUEST_ID_PREFIX,
  SAMPLE_AUTHORIZATIONS,
  SAMPLE_CAPTURES,
  SAMPLE_DISPUTES,
  SAMPLE_DISPUTE_ID_PREFIX,
  SAMPLE_EMAILS,
  SAMPLE_EVENTS,
  SAMPLE_INVOICES,
  SAMPLE_INVOICE_ID_PREFIX,
  SAMPLE_INVOICE_NUMBERS,
  SAMPLE_INVOICE_PAYMENTS,
  SAMPLE_ORDERS,
  SAMPLE_PAYOUT_BATCHES,
  SAMPLE_PAYOUT_ID_PREFIX,
  SAMPLE_PAYOUT_ITEMS,
  SAMPLE_PAYOUT_SENDER_BATCH_IDS,
  SAMPLE_PAYOUT_SENDER_ITEM_IDS,
  SAMPLE_PAYOUT_TRANSACTIONS,
  SAMPLE_PLANS,
  SAMPLE_PRODUCTS,
  SAMPLE_SALES,
  SAMPLE_STALE_SUBSCRIPTION_ID,
  SAMPLE_SUBSCRIBERS,
  SAMPLE_TRANSACTIONS,
  SAMPLE_WEBHOOK_ENDPOINTS,
} from "@/lib/sample-ids";
import { tempDataDir } from "../support/temp-data-dir";

tempDataDir("sample-ids", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

// One seed for the file: both blocks below read the same dataset out of the
// same temp data dir, one through the store and one through the router.
// Deferred so tempDataDir() above has set PAYPAL_EMULATOR_DATA_DIR before the seeder
// first reads the data dir. Belt and braces since #285: lib/db resolves the
// dir per use, so a static import would work too.
beforeAll(async () => {
  const { seedOfflineData } = await import("@/lib/emulator/seed");
  await seedOfflineData("manual");
});

/** Repo root: this file is `<root>/tests/unit/sample-ids.test.ts`. */
const ROOT = join(import.meta.dirname, "..", "..");

/** Where product code and tests live — everything that could hardcode one. */
const SCANNED_DIRS = ["lib", "app", "components", "e2e", "tests"];

/** The one file allowed to spell a sample identifier. */
const HOME = join("lib", "sample-ids.ts");

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mjs", ".cjs"];

/**
 * Every guarded value: ids and email addresses.
 *
 * Display names (`SAMPLE_NAMES`, `SAMPLE_PLAN_NAMES`) are deliberately NOT
 * guarded. "Pro Monthly" is a plausible plan name, and four unit tests use it
 * for plans of their own with their own ids; flagging those would invent a
 * coupling to the sample dataset that does not exist. An id or an email is
 * specific enough that a second occurrence really is the same fixture.
 */
const GUARDED: string[] = [
  ...Object.values(SAMPLE_ORDERS),
  ...Object.values(SAMPLE_CAPTURES),
  ...Object.values(SAMPLE_AUTHORIZATIONS),
  ...Object.values(SAMPLE_SALES),
  ...Object.values(SAMPLE_TRANSACTIONS),
  ...Object.values(SAMPLE_PLANS),
  ...Object.values(SAMPLE_PRODUCTS),
  ...Object.values(SAMPLE_SUBSCRIBERS),
  ...Object.values(SAMPLE_WEBHOOK_ENDPOINTS),
  ...Object.values(SAMPLE_EVENTS),
  ...Object.values(SAMPLE_DISPUTES),
  ...Object.values(SAMPLE_INVOICES),
  ...Object.values(SAMPLE_INVOICE_NUMBERS),
  ...Object.values(SAMPLE_INVOICE_PAYMENTS),
  ...Object.values(SAMPLE_PAYOUT_BATCHES),
  ...Object.values(SAMPLE_PAYOUT_ITEMS),
  ...Object.values(SAMPLE_PAYOUT_SENDER_BATCH_IDS),
  ...Object.values(SAMPLE_PAYOUT_SENDER_ITEM_IDS),
  ...Object.values(SAMPLE_PAYOUT_TRANSACTIONS),
  ...Object.values(SAMPLE_EMAILS),
  SAMPLE_STALE_SUBSCRIPTION_ID,
  MOCK_EVENT_ID_PREFIX,
  MOCK_REQUEST_ID_PREFIX,
  SAMPLE_DISPUTE_ID_PREFIX,
  SAMPLE_INVOICE_ID_PREFIX,
  SAMPLE_PAYOUT_ID_PREFIX,
];

/** Source files under the scanned directories, repo-relative. */
function sourceFiles(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry.startsWith(".")) continue;
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (SOURCE_EXTENSIONS.some((ext) => entry.endsWith(ext))) {
        found.push(relative(ROOT, path));
      }
    }
  };
  for (const dir of SCANNED_DIRS) walk(join(ROOT, dir));
  return found;
}

/**
 * The source with `//` and block comments removed, so prose about the sample
 * data reads freely while the code stays fenced. String contents are kept —
 * an id inside a string is exactly what this looks for.
 */
function withoutComments(source: string): string {
  const kept: string[] = [];
  let index = 0;
  let quote: string | null = null;
  while (index < source.length) {
    const char = source.charAt(index);
    if (quote) {
      if (char === "\\") {
        kept.push(source.slice(index, index + 2));
        index += 2;
        continue;
      }
      if (char === quote) quote = null;
      kept.push(char);
      index += 1;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      kept.push(char);
      index += 1;
      continue;
    }
    if (char === "/" && source.charAt(index + 1) === "/") {
      const end = source.indexOf("\n", index);
      index = end === -1 ? source.length : end;
      continue;
    }
    if (char === "/" && source.charAt(index + 1) === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end === -1 ? source.length : end + 2;
      continue;
    }
    kept.push(char);
    index += 1;
  }
  return kept.join("");
}

describe("sample identifiers live in lib/sample-ids.ts", () => {
  it("spells no sample id or email as a literal anywhere else", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles()) {
      if (file === HOME) continue;
      const code = withoutComments(readFileSync(join(ROOT, file), "utf8"));
      for (const value of GUARDED) {
        const count = code.split(value).length - 1;
        if (count > 0) {
          offenders.push(`${file}: ${count}× ${value}`);
        }
      }
    }
    // Printed, not just counted: the fix is per occurrence, so the failure
    // has to name every one of them.
    expect(
      offenders,
      `import them from @/lib/sample-ids instead:\n${offenders.join("\n")}`,
    ).toEqual([]);
  });

  it("guards the whole fixture set, so a new sample id cannot slip the fence", () => {
    // A regression guard on the guard: if a fixture group stops being read
    // here, its ids go unfenced silently.
    expect(GUARDED.length).toBe(
      Object.keys(SAMPLE_ORDERS).length +
        Object.keys(SAMPLE_CAPTURES).length +
        Object.keys(SAMPLE_AUTHORIZATIONS).length +
        Object.keys(SAMPLE_SALES).length +
        Object.keys(SAMPLE_TRANSACTIONS).length +
        Object.keys(SAMPLE_PLANS).length +
        Object.keys(SAMPLE_PRODUCTS).length +
        Object.keys(SAMPLE_SUBSCRIBERS).length +
        Object.keys(SAMPLE_WEBHOOK_ENDPOINTS).length +
        Object.keys(SAMPLE_EVENTS).length +
        Object.keys(SAMPLE_DISPUTES).length +
        Object.keys(SAMPLE_INVOICES).length +
        Object.keys(SAMPLE_INVOICE_NUMBERS).length +
        Object.keys(SAMPLE_INVOICE_PAYMENTS).length +
        Object.keys(SAMPLE_PAYOUT_BATCHES).length +
        Object.keys(SAMPLE_PAYOUT_ITEMS).length +
        Object.keys(SAMPLE_PAYOUT_SENDER_BATCH_IDS).length +
        Object.keys(SAMPLE_PAYOUT_SENDER_ITEM_IDS).length +
        Object.keys(SAMPLE_PAYOUT_TRANSACTIONS).length +
        Object.keys(SAMPLE_EMAILS).length +
        6,
    );
    expect([...new Set(GUARDED)]).toHaveLength(GUARDED.length);
  });
});

/** The same values, sorted, so a mismatch prints as a readable diff. */
function sorted(values: Iterable<string>): string[] {
  return [...values].sort();
}

describe("the seeder writes exactly these ids", () => {
  it("seeds every sample order, plan, product and subscriber under its constant", async () => {
    // Deferred for the same reason as the seeder at the top of the file.
    const store = await import("@/lib/sync-store");
    const { isOrder } = await import("@/types");

    const payments = await store.getSyncedPayments();
    expect(sorted(payments.filter(isOrder).map((p) => p.id))).toEqual(
      sorted(Object.values(SAMPLE_ORDERS)),
    );

    const transactions = payments
      .filter((p) => !isOrder(p))
      .map((p) => p.transactionId);
    expect(sorted(transactions)).toEqual(
      sorted([SAMPLE_TRANSACTIONS.completed, SAMPLE_TRANSACTIONS.pending]),
    );

    expect(sorted((await store.getSyncedPlans()).map((p) => p.id))).toEqual(
      sorted(Object.values(SAMPLE_PLANS)),
    );

    // The plan/product coupling #390 closed: each seeded plan names the
    // seeded product, and the product table holds exactly that product, so
    // the plan list and the catalog cannot disagree about it.
    const plans = await store.getSyncedPlans();
    expect(plans.map((plan) => plan.productId)).toEqual(
      plans.map(() => SAMPLE_PRODUCTS.acmeSaas),
    );
    expect(sorted((await store.getSyncedProducts()).map((p) => p.id))).toEqual(
      sorted(Object.values(SAMPLE_PRODUCTS)),
    );

    expect(sorted((await store.getSubscribers()).map((s) => s.id))).toEqual(
      sorted(Object.values(SAMPLE_SUBSCRIBERS)),
    );

    expect(
      sorted((await store.getSyncedWebhookEndpoints()).map((e) => e.id)),
    ).toEqual(sorted(Object.values(SAMPLE_WEBHOOK_ENDPOINTS)));
  });

  it("seeds every sample delivery and API-request row under its prefix", async () => {
    // Deferred for the same reason as the seeder above.
    const { getEvents } = await import("@/lib/webhook-store");
    const { getApiLogs } = await import("@/lib/api-log-store");

    expect(sorted((await getEvents()).map((e) => e.id))).toEqual(
      sorted(Object.values(SAMPLE_EVENTS)),
    );

    const requestIds = (await getApiLogs()).map((entry) => entry.id);
    expect(requestIds.length).toBeGreaterThan(0);
    for (const id of requestIds) {
      expect(id.startsWith(MOCK_REQUEST_ID_PREFIX)).toBe(true);
    }
  });

  it("seeds every sample invoice, payout batch and payout item", async () => {
    // Deferred for the same reason as the seeder above.
    const { getInvoices } = await import("@/lib/invoice-store");
    const { getPayoutBatches } = await import("@/lib/payout-store");

    expect(sorted((await getInvoices()).map((i) => i.id))).toEqual(
      sorted(Object.values(SAMPLE_INVOICES)),
    );
    const batches = await getPayoutBatches();
    expect(sorted(batches.map((b) => b.id))).toEqual(
      sorted(Object.values(SAMPLE_PAYOUT_BATCHES)),
    );
    expect(sorted(batches.flatMap((b) => b.items.map((i) => i.id)))).toEqual(
      sorted(Object.values(SAMPLE_PAYOUT_ITEMS)),
    );
  });

  it("raises each sample dispute against the capture and buyer it names", async () => {
    // Deferred for the same reason as the seeder above.
    const { getDisputes } = await import("@/lib/dispute-store");
    const disputes = await getDisputes();

    expect(sorted(disputes.map((d) => d.id))).toEqual(
      sorted(Object.values(SAMPLE_DISPUTES)),
    );

    const dispute = (id: string) => disputes.find((d) => d.id === id);
    // The coupling the seeder used to carry as a comment: a dispute's buyer
    // must be the buyer who owns the disputed order.
    expect(dispute(SAMPLE_DISPUTES.needsResponse)).toMatchObject({
      transactionId: SAMPLE_CAPTURES.chenCaptured,
      orderId: SAMPLE_ORDERS.chenCaptured,
      customer: SAMPLE_EMAILS.chen,
    });
    expect(dispute(SAMPLE_DISPUTES.buyerWon)).toMatchObject({
      transactionId: SAMPLE_CAPTURES.parkRefunded,
      orderId: SAMPLE_ORDERS.parkRefunded,
      customer: SAMPLE_EMAILS.park,
    });
    expect(dispute(SAMPLE_DISPUTES.sellerWon)).toMatchObject({
      transactionId: SAMPLE_CAPTURES.bianchiCaptured,
      orderId: SAMPLE_ORDERS.bianchiCaptured,
      customer: SAMPLE_EMAILS.bianchi,
    });
  });
});

/**
 * The seeded catalog, read back through the two endpoints that have to agree
 * about it. The store-level coupling is asserted above; this is the answer an
 * offline integration actually gets, which is what #390 was about: the plans
 * were seeded with no product, so the documented `product_id` filter replied
 * with an empty list on a fresh install and taught a reader their query was
 * wrong.
 */
describe("the seeded catalog answers the documented product filter", () => {
  let handlers: typeof HandlersModule;
  let auth: EmulatorRequestOptions;

  beforeAll(async () => {
    // Deferred for the same reason as the seeder above.
    handlers = await import("@/lib/emulator/handlers");
    const { issueToken } = await import("@/lib/emulator/auth");
    auth = {
      headers: new Headers({
        authorization: `Bearer ${issueToken().accessToken}`,
      }),
    };
  });

  function get(
    segments: string[],
    query = new URLSearchParams(),
  ): Promise<EmulatorResponse> {
    return handlers.handleEmulatorRequest("GET", segments, {}, query, auth);
  }

  function body(res: EmulatorResponse): Record<string, unknown> {
    return (res.body ?? {}) as Record<string, unknown>;
  }

  /** The ids a list response served, off the named array. */
  function ids(res: EmulatorResponse, key: string): string[] {
    const entries = (body(res)[key] ?? []) as Array<Record<string, unknown>>;
    return entries.map((entry) => String(entry.id));
  }

  // The page parameters a subscriptions integration really sends are on the
  // filtered rows: PayPal documents them on this operation, so the query
  // under test is the whole query rather than the filter alone.
  const PAGING = { page_size: "20", page: "1" };

  it.each([
    {
      rule: "the seeded product id serves every seeded plan",
      query: { product_id: SAMPLE_PRODUCTS.acmeSaas, ...PAGING },
      served: Object.values(SAMPLE_PLANS),
    },
    {
      rule: "boundary: another product's id serves an empty list",
      query: { product_id: "PROD-NOT-THE-SEEDED-ONE", ...PAGING },
      served: [],
    },
    {
      rule: "boundary: a blank product_id is no filter, so every seeded plan",
      query: { product_id: "" },
      served: Object.values(SAMPLE_PLANS),
    },
  ])("$rule", async ({ query, served }) => {
    const res = await get(
      ["v1", "billing", "plans"],
      new URLSearchParams(query),
    );

    expect(res.status).toBe(200);
    expect(sorted(ids(res, "plans"))).toEqual(sorted(served));
    expect(body(res).total_items).toBe(served.length);
  });

  it("lists the seeded product, so the filter and the catalog agree", async () => {
    const res = await get(["v1", "catalogs", "products"]);

    expect(res.status).toBe(200);
    expect(ids(res, "products")).toEqual([SAMPLE_PRODUCTS.acmeSaas]);
  });
});
