/**
 * "Reload samples" has to work in the state the wizard's escape hatch leaves.
 *
 * `syncAll()` used to reseed whenever offline was forced, which meant "no
 * credentials OR the env pin". Splitting that into a reseed for the PIN and a
 * refusal for "no stored profile" was right for the real-data path — an agent
 * asking `sync` for real data must not get sample data and a green tick — but
 * it broke the only button a zero-profile developer has. The header chip
 * derived its "Reload samples" label from `!hasProfiles` alone and still
 * called `syncAll()`, so:
 *
 *   fresh clone → wizard → "Start offline instead" → open the sync chip →
 *   Reload samples → red "No sandbox credentials" banner, nothing reseeded.
 *
 * That state is `dataSource: "mock"`, ZERO profiles, and no PAYPAL_EMULATOR_OFFLINE —
 * which is why the e2e suite never caught it: every offline server there runs
 * PAYPAL_EMULATOR_OFFLINE=1 and so only ever took the pin branch. This file pins the
 * state directly, and `e2e/setup.spec.ts` drives the button on the one server
 * that boots this way.
 *
 * `reloadSamples()` asks for samples by name, so it needs no credential to
 * say yes. The two things it must NOT become are a way to get real data
 * without a profile (the refusal below is still asserted on `syncAll`) and a
 * way to write sample rows into a sandbox database.
 */

import { beforeAll, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";

// Exactly the offline-by-choice state: no PAYPAL_EMULATOR_OFFLINE (`environment: null`)
// and no stored profile. The data source is chosen in `beforeAll`, the way
// "Start offline instead" chooses it.
tempDataDir("reload-samples", {
  environment: null,
  credentials: false,
  noForwardUrl: true,
});

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// The actions refuse a non-local caller (assertLocalRequest, #525), which
// needs a request context to read a Host from: the dashboard's own loopback.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

// Deferred so tempDataDir() above sets PAYPAL_EMULATOR_DATA_DIR before these modules
// first read it. Belt and braces since #285: the dir is resolved per use.
const { hasStoredCredentials, setDataSource } =
  await import("@/lib/state-store");
const { isOffline } = await import("@/lib/env");
const { NO_SANDBOX_CREDENTIALS_MESSAGE, addCredentialProfile } =
  await import("@/lib/credential-profiles");
const { reloadSamples, syncAll } = await import("@/app/actions/sync");
const { getDb } = await import("@/lib/db");

/** How many sample payments are actually in the offline database. */
async function paymentCount(): Promise<number> {
  const db = await getDb();
  const rows = await db.execute(
    "SELECT COUNT(*) AS n FROM synced_transactions",
  );
  return Number(rows.rows[0]?.n ?? 0);
}

beforeAll(async () => {
  // What loadMockData records. Nothing else about the install changes.
  await setDataSource("mock");
});

describe("reloadSamples in the offline-by-choice state", () => {
  it("reseeds with zero profiles and no PAYPAL_EMULATOR_OFFLINE", async () => {
    // The triple that used to produce a refusal under a "Reload samples"
    // label. Asserted rather than described, because the whole defect was
    // that this state is not the pinned-offline one.
    expect(hasStoredCredentials()).toBe(false);
    expect(process.env.PAYPAL_EMULATOR_OFFLINE).toBeUndefined();
    expect(await isOffline()).toBe(true);

    const result = await reloadSamples();

    expect(result).toEqual({ success: true });
    // Rows really came back: a "success" that seeded nothing would leave the
    // developer on the empty dashboard the button promised to fill.
    expect(await paymentCount()).toBeGreaterThan(0);
  });

  it("is idempotent, because the button can be clicked twice", async () => {
    const first = await paymentCount();
    expect(await reloadSamples()).toEqual({ success: true });
    expect(await paymentCount()).toBe(first);
  });

  it("does not make syncAll a way to get real data without a profile", async () => {
    // The refusal the MCP `sync` tool's own description promises. Reload
    // samples got its own action precisely so this one could keep saying no.
    expect(await syncAll("manual")).toEqual({
      success: false,
      error: NO_SANDBOX_CREDENTIALS_MESSAGE,
    });
  });
});

describe("reloadSamples outside offline mode", () => {
  it("refuses, so sample rows are never written into a sandbox database", async () => {
    // A stored profile plus dataSource "real" is sandbox mode, where
    // `seedOfflineData()` would write the sample set into the active
    // profile's database — `loadMockData` only flips the source to "mock"
    // AFTER seeding, so the fence has to be here rather than inferred from
    // the caller.
    const added = await addCredentialProfile({
      label: "Marketplace",
      clientId: "AeXampleClientId0000000000000000000000007890",
      secret: "EPrivateSecret000000000000000000000000001234",
    });
    expect(added).toEqual({ id: "marketplace" });
    await setDataSource("real");
    expect(await isOffline()).toBe(false);

    const result = await reloadSamples();

    expect(result.success).toBe(false);
    expect(result.error).toContain("Switch to the local emulator");
  });
});
