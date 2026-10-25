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
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import {
  sandboxDbFile,
  SECOND_CLIENT_ID,
  SECOND_PROFILE_ID,
  tempDataDir,
  TEST_PROFILE_ID,
} from "../support/temp-data-dir";
import {
  eventBody,
  paypalHeaders,
  routeFetch,
  tokenForClient,
  until,
  type FetchRouter,
} from "../support/webhook-ingest-harness";
import { setStoredProfiles, testProfile } from "../support/credential-profiles";
import { at } from "../support/at";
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

// Deferred imports, the pattern tempDataDir documents: they load after the
// data dir is set. Belt and braces since #285, when lib/db and
// lib/state-store started resolving their paths per use.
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
    await withDbEnv(FIRST, () =>
      store.replacePayments([payment("FIRST-1")], "reporting", ["reporting"]),
    );
    await withDbEnv(SECOND, () =>
      store.replacePayments([payment("SECOND-1")], "reporting", ["reporting"]),
    );
  });

  it("writes one sandbox.<profileId>.db per profile", async () => {
    const { listSandboxDbFiles } = await openDb();
    // Sorted by basename, which is why the second profile comes first.
    expect(listSandboxDbFiles()).toEqual([
      sandboxDbFile(SECOND_PROFILE_ID),
      sandboxDbFile(TEST_PROFILE_ID),
    ]);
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

    // `id` is PayPal Emulator's row key, which is derived from the transaction id it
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
    // …which is a fact PayPal knows too: the fake refuses to verify that
    // endpoint for any other app's token, so "verified" below is only
    // reachable by asking as the owner. Without this the fake said SUCCESS to
    // whatever bearer arrived, and ingest verifying the owner's webhook_id
    // with the ACTIVE profile's token looked indistinguishable from correct.
    router.ownWebhook("WH-OWNED-BY-SECOND", SECOND_CLIENT_ID);
    // …while PayPal Emulator is authenticating (and rendering) as the first.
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

  it("verified the delivery with the OWNING app's token", () => {
    const verify = router.to("/v1/notifications/verify-webhook-signature");
    expect(verify).toHaveLength(1);
    // The endpoint belongs to the second profile's app, so only its token
    // can be used to ask about it. Asking as the active profile is what
    // PayPal answers FAILURE to, which would file a real delivery as failed
    // and never forward it.
    expect(at(verify, 0).headers.authorization).toBe(
      `Bearer ${tokenForClient(SECOND_CLIENT_ID)}`,
    );
  });

  it("recorded it as verified, not as a signature failure", async () => {
    const { withDbEnv } = await openDb();
    const { getEvents } = await openWebhookStore();

    const [event] = await withDbEnv(SECOND, () => getEvents());
    expect(event?.verification).toBe("verified");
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

describe("a tunnel activation priced by a plan only the owning app has", () => {
  let router: FetchRouter;
  const PLAN_PATH = "/v1/billing/plans/P-OWNED-BY-SECOND";

  beforeAll(async () => {
    router = routeFetch();
    const { setTunnelWebhookId } = await import("@/lib/tunnel");
    setTunnelWebhookId("WH-OWNED-BY-SECOND", SECOND_PROFILE_ID);
    router.ownWebhook("WH-OWNED-BY-SECOND", SECOND_CLIENT_ID);
    // The plan lives in the SECOND profile's app too: PayPal answers 404 to
    // any other app's token, exactly as it would for a plan that app cannot
    // see. PayPal Emulator has synced no plans, so this read is the only price source.
    router.on(PLAN_PATH, (call) =>
      call.headers.authorization ===
      `Bearer ${tokenForClient(SECOND_CLIENT_ID)}`
        ? {
            json: {
              id: "P-OWNED-BY-SECOND",
              name: "Owner's plan",
              status: "ACTIVE",
              billing_cycles: [
                {
                  tenure_type: "REGULAR",
                  pricing_scheme: {
                    fixed_price: { value: "18.00", currency_code: "EUR" },
                  },
                },
              ],
            },
          }
        : { status: 404, json: { name: "RESOURCE_NOT_FOUND" } },
    );

    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);

    const { POST } = await import("@/app/api/webhooks/paypal/route");
    const res = await POST(
      new NextRequest("https://demo.trycloudflare.com/api/webhooks/paypal", {
        method: "POST",
        headers: {
          host: "demo.trycloudflare.com",
          "content-type": "application/json",
          ...paypalHeaders({ transmissionId: "TUNNEL-ACTIVATION-1" }),
        },
        // A trial activation: no last payment, so only the plan prices it.
        body: JSON.stringify({
          id: "EVT-ACTIVATED-OWNED",
          event_type: "BILLING.SUBSCRIPTION.ACTIVATED",
          resource: { id: "I-OWNED-BY-SECOND", plan_id: "P-OWNED-BY-SECOND" },
        }),
      }),
    );
    expect(res.status).toBe(200);
  });

  it("reads the plan with the OWNING app's token and files the priced subscriber in its file", async () => {
    const { withDbEnv } = await openDb();
    const store = await openStore();
    const sub = await until("the owner's subscriber", () =>
      withDbEnv(SECOND, () => store.getSubscriberById("I-OWNED-BY-SECOND")),
    );

    const reads = router.to(PLAN_PATH);
    expect(reads).toHaveLength(1);
    expect(at(reads, 0).headers.authorization).toBe(
      `Bearer ${tokenForClient(SECOND_CLIENT_ID)}`,
    );
    expect(sub).toMatchObject({
      planName: "Owner's plan",
      price: { amount: 18, currency: "EUR" },
    });
    expect(
      await withDbEnv(FIRST, () =>
        store.getSubscriberById("I-OWNED-BY-SECOND"),
      ),
    ).toBeNull();
  });
});

describe("writing through the mode, with no env pinned", () => {
  // Everything above pins the env explicitly, which is what a delivery does.
  // A page render and a sync do not: they call getDb(), and the file comes
  // out of resolveDbEnv() → the ACTIVE profile. That resolution is the one
  // link the explicit tests cannot exercise, and a regression in it would
  // send every write to one file while every assertion still passed.
  async function activate(profileId: string): Promise<void> {
    const { ACTIVE_PROFILE_KEY, setConfig, activeProfileIdSync } =
      await import("@/lib/state-store");
    await setConfig(ACTIVE_PROFILE_KEY, profileId);
    expect(activeProfileIdSync()).toBe(profileId);
  }

  afterAll(() => activate(TEST_PROFILE_ID));

  it("follows the active profile from one file to the other", async () => {
    const store = await openStore();
    const { withDbEnv } = await openDb();

    await activate(TEST_PROFILE_ID);
    await store.replacePayments([payment("UNPINNED-FIRST")], "reporting", [
      "reporting",
    ]);
    await activate(SECOND_PROFILE_ID);
    await store.replacePayments([payment("UNPINNED-SECOND")], "reporting", [
      "reporting",
    ]);

    // Read back with the env pinned, so the assertion names the FILE rather
    // than repeating whatever the resolver just did.
    const [first, second] = await Promise.all([
      withDbEnv(FIRST, () => store.getSyncedPayments()),
      withDbEnv(SECOND, () => store.getSyncedPayments()),
    ]);
    expect(first.map((p) => p.id)).toEqual([payment("UNPINNED-FIRST").id]);
    expect(second.map((p) => p.id)).toEqual([payment("UNPINNED-SECOND").id]);
  });

  it("resolves offline once no stored profile can be selected", async () => {
    const { resolveDbEnv } = await import("@/lib/state-store");
    const { envDbPath } = await openDb();
    await setStoredProfiles([]);

    // No profile, no sandbox file: the resolver's fallback has to be a file
    // that exists for every install rather than `sandbox.null.db`.
    expect(resolveDbEnv()).toBe("offline");
    expect(envDbPath(resolveDbEnv())).toBe(join(dir, "offline.db"));

    await setStoredProfiles([
      testProfile({ id: TEST_PROFILE_ID }),
      testProfile({ id: SECOND_PROFILE_ID, label: "Second sandbox" }),
    ]);
  });

  it("keeps a profile id that would escape the data directory out of the list", async () => {
    const { readCredentialProfiles } = await import("@/lib/state-store");
    // The id NAMES a file, so `../../evil` would point a database at an
    // arbitrary path. One parser, one rule (normaliseProfile).
    await setStoredProfiles([
      testProfile({ id: "../../evil" }),
      testProfile({ id: "ok-profile" }),
    ]);
    expect(readCredentialProfiles().map((p) => p.id)).toEqual(["ok-profile"]);

    await setStoredProfiles([
      testProfile({ id: TEST_PROFILE_ID }),
      testProfile({ id: SECOND_PROFILE_ID, label: "Second sandbox" }),
    ]);
  });
});
