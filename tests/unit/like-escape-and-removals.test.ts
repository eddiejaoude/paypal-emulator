/**
 * Two claims the store made silently and now makes out loud:
 *
 *   1. A search term is matched LITERALLY. `%` and `_` are LIKE wildcards and
 *      the query text reaches the pattern directly, so searching for "50%"
 *      used to match every row whose key merely started with "50".
 *   2. A payments sync that DROPS stored rows says how many. The table is
 *      replaced wholesale, so narrowing the sync window discards everything
 *      outside it — and the run history only ever reported the writes.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type { PaymentTransaction } from "@/types";

const dir = mkdtempSync(`${tmpdir()}/studio-like-`);
process.env.STUDIO_DATA_DIR = dir;
process.env.PAYPAL_ENVIRONMENT = "offline";
delete process.env.PAYPAL_CLIENT_ID;
delete process.env.PAYPAL_CLIENT_SECRET;

// Imported after the env var is set: lib/db resolves its data directory at
// module load.
const storePromise = import("@/lib/sync-store");

function tx(id: string, customer = "buyer@example.com"): PaymentTransaction {
  return {
    kind: "transaction",
    id,
    transactionId: id,
    status: "COMPLETED",
    amount: 10,
    currency: "USD",
    customer,
    createdAt: "2026-08-01T00:00:00.000Z",
  };
}

const DATASET = [
  tx("50%OFF"),
  tx("5012345"),
  tx("A_B"),
  tx("AXB"),
  tx("PLAIN-1"),
];

beforeAll(async () => {
  const store = await storePromise;
  await store.replacePayments(DATASET);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("payments search", () => {
  it("treats % in the query as a character, not a wildcard", async () => {
    const store = await storePromise;
    const rows = await store.getPaymentsPage(10, 0, { q: "50%" });
    expect(rows.map((r) => r.id)).toEqual(["50%OFF"]);
    // And the count agrees with the page — they share one WHERE clause.
    expect(await store.countPayments({ q: "50%" })).toBe(1);
  });

  it("treats _ in the query as a character, not a single-char wildcard", async () => {
    const store = await storePromise;
    const rows = await store.getPaymentsPage(10, 0, { q: "A_B" });
    expect(rows.map((r) => r.id)).toEqual(["A_B"]);
  });

  it("still matches a substring anywhere in the row", async () => {
    const store = await storePromise;
    const rows = await store.getPaymentsPage(10, 0, { q: "OFF" });
    expect(rows.map((r) => r.id)).toEqual(["50%OFF"]);
  });
});

describe("replacePayments", () => {
  it("reports the rows the replacement dropped", async () => {
    const store = await storePromise;
    // Two of the five keys survive; three are not in the incoming set.
    const shrunk = await store.replacePayments([tx("PLAIN-1"), tx("A_B")]);
    expect(shrunk.removed).toBe(3);

    // Growing the set removes nothing, even though rows were rewritten.
    const grown = await store.replacePayments([
      tx("PLAIN-1"),
      tx("A_B"),
      tx("NEW-1"),
    ]);
    expect(grown.removed).toBe(0);

    // A same-size replacement that swaps identities still reports the loss.
    const swapped = await store.replacePayments([
      tx("PLAIN-1"),
      tx("A_B"),
      tx("NEW-2"),
    ]);
    expect(swapped.removed).toBe(1);
  });
});
