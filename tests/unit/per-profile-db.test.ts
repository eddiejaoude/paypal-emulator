/**
 * One database file PER SANDBOX PROFILE, and the routing that keeps them
 * apart (#274 phase 3).
 *
 * The guarantee under test is unrecoverability: subscribers and webhook
 * deliveries only ever arrive by webhook — PayPal has no list-subscribers
 * API and will not redeliver on demand — so two sandbox accounts whose rows
 * land in one file can never be separated again. Everything here is asserted
 * on the files on disk and on what each file reads back, never on an
 * internal: a shared connection handle, a shared basename or a delivery
 * filed against the active profile instead of the owning one all look
 * identical from the inside and all produce the same mixed dataset.
 *
 * Real SQLite in a temp dir, two seeded profiles, and the REAL route handler
 * for the delivery case — the routing decision being tested is the route's.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import {
  sandboxDbFile,
  SECOND_PROFILE_ID,
  tempDataDir,
  TEST_PROFILE_ID,
} from "../support/temp-data-dir";
import {
  eventBody,
  paypalHeaders,
  routeFetch,
  type FetchRouter,
} from "../support/webhook-ingest-harness";
import { setStoredProfiles, testProfile } from "../support/credential-profiles";
import { withRowKey } from "@/lib/payment-key";
import type { DbEnv } from "@/lib/state-store";

const dir = tempDataDir("per-profile-db", {
  environment: null,
  credentials: true,
  profiles: 2,
  noForwardUrl: true,
});

/** The two profiles' database environments, as every caller names them. */
const FIRST: DbEnv = { sandbox: TEST_PROFILE_ID };
const SECOND: DbEnv = { sandbox: SECOND_PROFILE_ID };

// Deferred imports, the pattern tempDataDir documents: lib/db and
// lib/state-store resolve their paths at module load.
const openDb = () => import("@/lib/db");
const openStore = () => import("@/lib/sync-store");
const openWebhookStore = () => import("@/lib/webhook-store");

/** One reporting row, identifiable by the profile it was written for. */
function payment(transactionId: string) {
  return withRowKey({
    kind: "transaction",
    transactionId,
    eventCode: "T0006",
    status: "COMPLETED",
    amount: 10,
    currency: "USD",
    customer: "buyer@example.com",
    createdAt: "2026-02-01T10:00:00Z",
    updatedAt: "2026-02-01T10:00:00Z",
  });
}

describe("two profiles synced in turn", () => {
  beforeAll(async () => {
    const { withDbEnv } = await openDb();
    const store = await openStore();
    // A sync writes through the same store functions the sync action calls;
    // what makes this "in turn" is that each runs against its own env.
    await withDbEnv(FIRST, () => store.replacePayments([payment("FIRST-1")]));
    await withDbEnv(SECOND, () => store.replacePayments([payment("SECOND-1")]));
  });

  it("writes one sandbox.<profileId>.db per profile and no sandbox.db", async () => {
    const { listSandboxDbFiles } = await openDb();
    // Sorted by basename, which is why the second profile comes first.
    expect(listSandboxDbFiles()).toEqual([
      sandboxDbFile(SECOND_PROFILE_ID),
      sandboxDbFile(TEST_PROFILE_ID),
    ]);
    // The pre-per-profile name must never appear: nothing in this Studio can
    // open it, so a file called sandbox.db would be data nothing reads.
    expect(readdirSync(dir)).not.toContain("sandbox.db");
    expect(existsSync(join(dir, sandboxDbFile(TEST_PROFILE_ID)))).toBe(true);
    expect(existsSync(join(dir, sandboxDbFile(SECOND_PROFILE_ID)))).toBe(true);
  });

  it("keeps each profile's rows out of the other's file", async () => {
    const { withDbEnv } = await openDb();
    const store = await openStore();

    const [first, second] = await Promise.all([
      withDbEnv(FIRST, () => store.getSyncedPayments()),
      withDbEnv(SECOND, () => store.getSyncedPayments()),
    ]);

    // `id` is Studio's row key, which is derived from the transaction id it
    // was built from — enough to say whose row this is.
    expect(first.map((p) => p.id)).toEqual([payment("FIRST-1").id]);
    expect(second.map((p) => p.id)).toEqual([payment("SECOND-1").id]);
  });

  it("opens a distinct client per file, so no two profiles share a dataset", async () => {
    const { getDbForEnv } = await openDb();
    const [a, b, aAgain] = await Promise.all([
      getDbForEnv(FIRST),
      getDbForEnv(SECOND),
      getDbForEnv(FIRST),
    ]);

    // Same env → the cached client (keyed by basename, so a freshly built
    // `{ sandbox: id }` object still hits). Different env → never.
    expect(a).toBe(aAgain);
    expect(a).not.toBe(b);
  });

  it("reports existence per profile, without creating the file it is asked about", async () => {
    const { envDbExists } = await openDb();
    expect(envDbExists(FIRST)).toBe(true);
    expect(envDbExists({ sandbox: "never-added" })).toBe(false);
    expect(existsSync(join(dir, sandboxDbFile("never-added")))).toBe(false);
  });
});

describe("a tunnel delivery while a different profile is active", () => {
  let router: FetchRouter;

  beforeAll(async () => {
    router = routeFetch();
    const { setTunnelWebhookId } = await import("@/lib/tunnel");
    // The endpoint lives in the SECOND profile's PayPal app…
    setTunnelWebhookId("WH-OWNED-BY-SECOND", SECOND_PROFILE_ID);
    // …while Studio is authenticating (and rendering) as the first.
    const { activeProfileIdSync } = await import("@/lib/state-store");
    expect(activeProfileIdSync()).toBe(TEST_PROFILE_ID);

    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);

    const { POST } = await import("@/app/api/webhooks/paypal/route");
    // A real tunnel delivery: non-loopback Host, no Origin (PayPal's delivery
    // agent is not a browser), PayPal's five signature headers.
    const res = await POST(
      new NextRequest("https://demo.trycloudflare.com/api/webhooks/paypal", {
        method: "POST",
        headers: {
          host: "demo.trycloudflare.com",
          "content-type": "application/json",
          ...paypalHeaders({ transmissionId: "TUNNEL-DELIVERY-1" }),
        },
        body: eventBody({ id: "EVT-OWNED", type: "PAYMENT.CAPTURE.COMPLETED" }),
      }),
    );
    expect(res.status).toBe(200);
  });

  it("verified the delivery against PayPal, so it is a real one", () => {
    expect(
      router.to("/v1/notifications/verify-webhook-signature"),
    ).toHaveLength(1);
  });

  it("files it in the OWNING profile's database file", async () => {
    const { withDbEnv } = await openDb();
    const { getEvents } = await openWebhookStore();

    const owner = await withDbEnv(SECOND, () => getEvents());
    expect(owner.map((e) => e.id)).toContain("TUNNEL-DELIVERY-1");
  });

  it("leaves the ACTIVE profile's file untouched", async () => {
    const { withDbEnv } = await openDb();
    const { getEvents } = await openWebhookStore();

    // The bug this asserts against: routing by "whatever is active" puts a
    // real delivery for account B into account A's file, and no re-sync can
    // ever take it back out.
    const active = await withDbEnv(FIRST, () => getEvents());
    expect(active.map((e) => e.id)).not.toContain("TUNNEL-DELIVERY-1");
  });
});

describe("the factory reset's sweep of unreachable files", () => {
  it("deletes a sandbox file whose profile is gone, and keeps the stored ones", async () => {
    const { removeOrphanedEnvDbs } = await openDb();

    // A file left by a profile the developer deleted (delete keeps the data
    // by default), plus the pre-live-removal leftover, plus WAL sidecars —
    // each holding rows behind a button that says "delete everything".
    for (const name of [
      sandboxDbFile("deleted-profile"),
      `${sandboxDbFile("deleted-profile")}-wal`,
      "live.db",
    ]) {
      writeFileSync(join(dir, name), "leftover rows");
    }

    const removed = removeOrphanedEnvDbs();
    expect(removed.sort()).toEqual([
      "live.db",
      sandboxDbFile("deleted-profile"),
    ]);
    expect(existsSync(join(dir, sandboxDbFile("deleted-profile")))).toBe(false);
    expect(
      existsSync(join(dir, `${sandboxDbFile("deleted-profile")}-wal`)),
    ).toBe(false);
    expect(existsSync(join(dir, "live.db"))).toBe(false);

    // The profiles that still exist keep theirs. Runs last in this file
    // because it is the one case that deletes anything.
    expect(existsSync(join(dir, sandboxDbFile(TEST_PROFILE_ID)))).toBe(true);
    expect(existsSync(join(dir, sandboxDbFile(SECOND_PROFILE_ID)))).toBe(true);
  });

  it("treats a profile list Studio cannot parse as no profiles at all", async () => {
    const { readCredentialProfiles } = await import("@/lib/state-store");
    // An id that would escape the data directory is not a profile: the id
    // names a file, so `../../evil` would point a database at an arbitrary
    // path. One parser, one rule (normaliseProfile).
    await setStoredProfiles([
      testProfile({ id: "../../evil" }),
      testProfile({ id: "ok-profile" }),
    ]);
    expect(readCredentialProfiles().map((p) => p.id)).toEqual(["ok-profile"]);

    await setStoredProfiles([
      testProfile({ id: TEST_PROFILE_ID }),
      testProfile({ id: SECOND_PROFILE_ID }),
    ]);
  });
});
