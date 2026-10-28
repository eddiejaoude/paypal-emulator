/**
 * Adding a sandbox app under a label that has been used before (#274 phase
 * 3), and why the id it gets is a data-safety rule rather than cosmetics.
 *
 * A profile id NAMES a database file (`sandbox.<id>.db`), and deleting a
 * profile keeps that file by default — the rows in it, subscribers above all,
 * arrived by webhook and PayPal has no API to hand them back, so a mis-click
 * may not destroy them. Those two facts together mean a re-used id is a
 * re-used FILE: mint the bare slug again and the next developer to type
 * "Marketplace" opens the previous account's subscribers, under their own
 * credentials, with nothing on screen to say so. That is precisely the
 * cross-contamination per-profile databases exist to make unrepresentable,
 * and it was reachable through the DEFAULT (keep) branch of the delete strip.
 *
 * So a file on disk is as good as a stored profile when it comes to claiming
 * a name. Asserted end to end, through the real Server Actions and the real
 * SQLite files, because the bug was invisible at every level above the path.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { sandboxDbFile, tempDataDir } from "../support/temp-data-dir";
import { withRowKey } from "@/lib/payment-key";

const dir = tempDataDir("profile-id-reuse", {
  environment: null,
  credentials: false,
  noForwardUrl: true,
});

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// Every credential action refuses a non-local caller, which needs a request
// context to read a host from.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

// Deferred so tempDataDir() above sets PAYPAL_EMULATOR_DATA_DIR before these modules
// first read it. Belt and braces since #285: the dir is resolved per use.
const openDb = () => import("@/lib/db");
const openStore = () => import("@/lib/sync-store");
const { removeCredentialProfile, saveCredentialProfile } =
  await import("@/app/actions/credentials");

/** Two different PayPal apps, which is the whole point of the case. */
const FIRST_PAIR = {
  clientId: "AeFirstMarketplaceApp00000000000000000000aaaa",
  secret: "EFirstMarketplaceSecret00000000000000000000bbbb",
};
const SECOND_PAIR = {
  clientId: "AeSecondMarketplaceApp0000000000000000000cccc",
  secret: "ESecondMarketplaceSecret000000000000000000dddd",
};

/** The label both accounts are added under. */
const LABEL = "Marketplace";

/** One synced row, so "can it read the other's data?" has an answer. */
function payment(transactionId: string) {
  return withRowKey({
    kind: "transaction",
    transactionId,
    eventCode: "T0006",
    status: "COMPLETED",
    amount: 25,
    currency: "USD",
    customer: "buyer@example.com",
    createdAt: "2026-04-01T09:00:00Z",
    updatedAt: "2026-04-01T09:00:00Z",
  });
}

beforeEach(() => {
  // Every pair is accepted: what is under test is the id, not the exchange.
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify({ access_token: "A21AA", expires_in: 0 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    ),
  );
});

describe("re-adding a label whose kept database file is still on disk", () => {
  it("mints a new id, so the new account cannot open the old one's rows", async () => {
    const { envDbPath, withDbEnv } = await openDb();
    const store = await openStore();

    const first = await saveCredentialProfile({ label: LABEL, ...FIRST_PAIR });
    expect(first).toMatchObject({ success: true, profileId: "marketplace" });
    const firstEnv = { sandbox: "marketplace" } as const;
    await withDbEnv(firstEnv, () =>
      store.replacePayments([payment("MARKETPLACE-ONE")], "reporting", [
        "reporting",
      ]),
    );

    // The default delete: the credential is forgotten, the data is not.
    await removeCredentialProfile("marketplace");
    expect(existsSync(envDbPath(firstEnv))).toBe(true);

    // A DIFFERENT PayPal app, typed under the same name — the commonest way
    // to reach this at all is re-adding the app you just removed by mistake,
    // and the second commonest is two developers using one label.
    const second = await saveCredentialProfile({
      label: LABEL,
      ...SECOND_PAIR,
    });
    expect(second).toMatchObject({
      success: true,
      profileId: "marketplace-2",
    });
    const secondEnv = { sandbox: "marketplace-2" } as const;

    // The two accounts do not share a path…
    expect(envDbPath(secondEnv)).not.toBe(envDbPath(firstEnv));
    expect(envDbPath(secondEnv)).toBe(
      `${dir}/${sandboxDbFile("marketplace-2")}`,
    );

    // …and the new account's file is empty, which is the assertion the bug
    // failed: it used to read back the previous account's transactions.
    const rows = await withDbEnv(secondEnv, () => store.getSyncedPayments());
    expect(rows).toEqual([]);

    // The kept file still holds what it held, reachable by name for the
    // developer who wants it back.
    const kept = await withDbEnv(firstEnv, () => store.getSyncedPayments());
    expect(kept.map((r) => r.id)).toEqual([payment("MARKETPLACE-ONE").id]);
  });

  it("counts a file with no profile as taken, even with nothing stored", async () => {
    const { listSandboxDbProfileIds } = await openDb();
    const { readCredentialProfiles } = await import("@/lib/state-store");

    // State after the case above: one stored profile, two files. The id both
    // halves of the minting rule have to agree on is the FILE's. Sorted by
    // basename, where "sandbox.marketplace-2.db" sorts before
    // "sandbox.marketplace.db".
    expect(listSandboxDbProfileIds()).toEqual(["marketplace-2", "marketplace"]);
    expect(readCredentialProfiles().map((p) => p.id)).toEqual([
      "marketplace-2",
    ]);

    // A third "Marketplace" skips both.
    const third = await saveCredentialProfile({ label: LABEL, ...FIRST_PAIR });
    expect(third).toMatchObject({ profileId: "marketplace-3" });
  });
});
