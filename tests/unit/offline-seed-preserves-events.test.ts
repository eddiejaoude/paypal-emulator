/**
 * Re-seeding the offline sample dataset must not destroy deliveries PayPal Emulator
 * received.
 *
 * seedOfflineData() runs on the first dashboard load of an empty store AND on
 * every offline "Reload samples" click, so a wholesale wipe here throws away
 * the event feed: tunnel and poll deliveries PayPal can never re-send, the
 * fixtures developers pull from them, and the handler-coverage evidence built
 * on them. Only the seeder's own MOCK-RCV-* fixtures may be cleared.
 *
 * Runs against a real SQLite file in a temp dir (same harness as
 * migrate-db.test.ts) — the guarantee is about SQL, so it is tested in SQL.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { MOCK_EVENT_ID_PREFIX, SAMPLE_EVENTS } from "@/lib/sample-ids";
import { tempDataDir } from "../support/temp-data-dir";

tempDataDir("seed", { environment: "offline", credentials: false });
/** A delivery that arrived for real — the thing that must survive. */
function receivedEvent(id: string, type = "PAYMENT.CAPTURE.COMPLETED") {
  return {
    id,
    type,
    receivedAt: new Date().toISOString(),
    headers: { "paypal-transmission-id": id },
    rawBody: JSON.stringify({
      id,
      event_type: type,
      resource: { id: "CAP-1" },
    }),
    forwarded: true,
    attempts: [
      {
        timestamp: new Date().toISOString(),
        targetUrl: "http://localhost:3000/hook",
        status: 200,
        latencyMs: 12,
      },
    ],
    verification: "verified" as const,
  };
}

beforeAll(async () => {
  const { seedOfflineData } = await import("@/lib/emulator/seed");
  await seedOfflineData("manual");
});

describe("seedOfflineData — re-seeding preserves received deliveries", () => {
  it("keeps tunnel/poll deliveries and emulator deliveries across a re-seed", async () => {
    const { addEvent, getEvents } = await import("@/lib/webhook-store");
    const { seedOfflineData } = await import("@/lib/emulator/seed");

    // A real tunnel delivery and an emulator/simulator one, received after
    // the first seed — exactly the state a developer builds up.
    await addEvent(receivedEvent("WH-TUNNEL-REAL-1"));
    await addEvent(
      receivedEvent("WH-MOCK-SIMULATED-1", "PAYMENT.CAPTURE.REFUNDED"),
    );

    const before = await getEvents();
    const sampleCount = before.filter((e) =>
      e.id.startsWith(MOCK_EVENT_ID_PREFIX),
    ).length;
    expect(sampleCount).toBeGreaterThan(0);

    // The offline "Reload samples" action.
    await seedOfflineData("manual");

    const after = await getEvents();
    const ids = after.map((e) => e.id);
    expect(ids).toContain("WH-TUNNEL-REAL-1");
    expect(ids).toContain("WH-MOCK-SIMULATED-1");

    // ...with their state intact, not just their row.
    const tunnel = after.find((e) => e.id === "WH-TUNNEL-REAL-1");
    expect(tunnel?.verification).toBe("verified");
    expect(tunnel?.forwarded).toBe(true);
    expect(tunnel?.attempts).toHaveLength(1);

    // The samples are refreshed, not duplicated.
    expect(
      after.filter((e) => e.id.startsWith(MOCK_EVENT_ID_PREFIX)),
    ).toHaveLength(sampleCount);
  });

  it("still refreshes stale sample rows", async () => {
    const { addEvent, getEvent } = await import("@/lib/webhook-store");
    const { seedOfflineData } = await import("@/lib/emulator/seed");

    // A sample row doctored to look stale — a re-seed must overwrite it.
    await addEvent({
      ...receivedEvent(SAMPLE_EVENTS.captureCompleted, "STALE.SAMPLE"),
      receivedAt: "2020-01-01T00:00:00.000Z",
    });
    expect((await getEvent(SAMPLE_EVENTS.captureCompleted))?.type).toBe(
      "STALE.SAMPLE",
    );

    await seedOfflineData("manual");

    const refreshed = await getEvent(SAMPLE_EVENTS.captureCompleted);
    expect(refreshed?.type).not.toBe("STALE.SAMPLE");
    expect(refreshed?.receivedAt).not.toBe("2020-01-01T00:00:00.000Z");
  });

  it("drops sample rows that are no longer part of the sample set", async () => {
    const { addEvent, getEvent } = await import("@/lib/webhook-store");
    const { seedOfflineData } = await import("@/lib/emulator/seed");

    // A leftover from an older PayPal Emulator version whose sample set was bigger.
    await addEvent(receivedEvent(`${MOCK_EVENT_ID_PREFIX}999`, "OLD.SAMPLE"));
    await seedOfflineData("manual");
    expect(await getEvent(`${MOCK_EVENT_ID_PREFIX}999`)).toBe(undefined);
  });
});

describe("seedOfflineData — the sample dataset is not unseen activity", () => {
  it("leaves the Activity badge at zero, seeded rows and all", async () => {
    const { seedOfflineData } = await import("@/lib/emulator/seed");
    const { getUnseenActivityCount } = await import("@/lib/activity");

    // Every seeded row is written NOW, so its ingest time is now — which is
    // exactly what the unseen count measures (#146). Without the seeder
    // marking itself seen, a fresh offline install would open on a badge
    // announcing the dataset that shipped with it, and a "Reload samples"
    // click would announce the rows the click had just rewritten.
    await seedOfflineData("manual");
    expect(await getUnseenActivityCount()).toBe(0);
  });
});
