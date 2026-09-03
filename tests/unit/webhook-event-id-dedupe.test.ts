/**
 * One stored row — and therefore one forward — per PayPal EVENT id, plus the
 * row cap that keeps the internet-facing surface from filling the disk.
 *
 * PayPal redelivers an event it did not get a 2xx for, and each attempt
 * carries its OWN PayPal-Transmission-Id (and, after a rotation, its own
 * signing certificate). The transmission id is the row's primary key, so it
 * cannot recognise two attempts as one event: dedupe has to key on the event
 * id inside the body, and it has to be the DATABASE that enforces it. A
 * look-before-insert is two statements, and two concurrent redeliveries can
 * both read "not seen" before either writes — both stored, both forwarded,
 * and the developer's handler invoked twice for one payment.
 *
 * `addEventIfNew` is the single gate: every caller (the receive route, the
 * poller) forwards and processes only when it returns true, so "one row" and
 * "one forward" are the same claim, tested here as one.
 *
 * Runs against a real SQLite file in a temp dir (same harness as
 * offline-seed-preserves-events.test.ts) — the guarantee is a UNIQUE index
 * and a DELETE, so it is tested in SQL rather than against a stub.
 */
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { relative } from "node:path";
import { tmpdir } from "node:os";
import type { DeliveryOrigin, EventVerification } from "@/lib/webhook-policy";
import type { ReceivedEvent } from "@/lib/webhook-store";

const dir = mkdtempSync(`${tmpdir()}/studio-dedupe-`);
// lib/db.ts joins STUDIO_DATA_DIR onto cwd, so hand it a relative path.
process.env.STUDIO_DATA_DIR = relative(process.cwd(), dir);
// Force offline: no credentials, explicit environment → offline.db.
process.env.PAYPAL_ENVIRONMENT = "offline";
delete process.env.PAYPAL_CLIENT_ID;
delete process.env.PAYPAL_CLIENT_SECRET;

/**
 * A delivery of PayPal event `eventId`, arriving as attempt
 * `transmissionId`. Everything a redelivery is allowed to change is a
 * parameter: PayPal re-signs each attempt, and it rotates the certificate
 * those signatures chain to.
 */
function delivery(opts: {
  eventId: string;
  transmissionId: string;
  certUrl?: string;
  verification?: EventVerification;
  origin?: DeliveryOrigin;
  receivedAt?: string;
}): ReceivedEvent {
  return {
    id: opts.transmissionId,
    type: "PAYMENT.CAPTURE.COMPLETED",
    receivedAt: opts.receivedAt ?? new Date().toISOString(),
    headers: {
      "paypal-transmission-id": opts.transmissionId,
      "paypal-transmission-time": new Date().toISOString(),
      "paypal-transmission-sig": `sig-${opts.transmissionId}`,
      "paypal-auth-algo": "SHA256withRSA",
      "paypal-cert-url":
        opts.certUrl ??
        "https://api.paypal.com/v1/notifications/certs/CERT-OLD",
    },
    rawBody: JSON.stringify({
      id: opts.eventId,
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: { id: `CAP-${opts.eventId}` },
    }),
    forwarded: false,
    attempts: [],
    verification: opts.verification ?? "verified",
    origin: opts.origin ?? "tunnel",
    processed: false,
  };
}

// lib/db.ts and lib/webhook-store.ts read STUDIO_DATA_DIR / PAYPAL_ENVIRONMENT
// at import time, so they are imported inside each test rather than at the top
// (a static import is hoisted above the assignments above and would open the
// developer's real database) — the same pattern as the sibling harnesses.
const openStore = () => import("@/lib/webhook-store");
const openDb = async () => (await import("@/lib/db")).getDb();

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("addEventIfNew — event-id dedupe", () => {
  it("stores one row and reports one winner for concurrent redeliveries", async () => {
    const eventId = `WH-CONCURRENT-${Date.now()}`;
    const { addEventIfNew } = await openStore();
    const db = await openDb();

    // Two attempts of the SAME event, in flight at once. Different
    // transmission ids (PayPal re-signs each attempt) and a rotated
    // certificate on the second — neither of which the old identity check
    // tolerated, and neither of which makes this a different event.
    const results = await Promise.all([
      addEventIfNew(delivery({ eventId, transmissionId: `tx-a-${eventId}` })),
      addEventIfNew(
        delivery({
          eventId,
          transmissionId: `tx-b-${eventId}`,
          certUrl: "https://api.paypal.com/v1/notifications/certs/CERT-ROTATED",
        }),
      ),
    ]);

    // Exactly one caller is told it stored the event, so exactly one forwards.
    expect(results.filter(Boolean)).toHaveLength(1);

    const stored = await db.execute({
      sql: `SELECT COUNT(*) AS n FROM webhook_events WHERE payload_event_id = ?`,
      args: [eventId],
    });
    expect(Number(stored.rows[0].n)).toBe(1);
  });

  it("keeps the first delivery, not the last", async () => {
    const eventId = `WH-FIRST-WINS-${Date.now()}`;
    const { addEventIfNew, getEvent } = await openStore();
    expect(
      await addEventIfNew(
        delivery({ eventId, transmissionId: `tx-first-${eventId}` }),
      ),
    ).toBe(true);
    expect(
      await addEventIfNew(
        delivery({ eventId, transmissionId: `tx-second-${eventId}` }),
      ),
    ).toBe(false);

    // The stored row is still the original attempt: a duplicate must not
    // overwrite state the first delivery already reached.
    expect((await getEvent(`tx-first-${eventId}`))?.verification).toBe(
      "verified",
    );
    expect(await getEvent(`tx-second-${eventId}`)).toBe(undefined);
  });

  it("still refuses a replayed transmission id", async () => {
    const { addEventIfNew } = await openStore();
    // The primary key keeps its own check underneath the event-id one: the
    // transmission id is an attacker-controllable header over the tunnel.
    const transmissionId = `tx-replay-${Date.now()}`;
    expect(
      await addEventIfNew(
        delivery({ eventId: `WH-REPLAY-A-${transmissionId}`, transmissionId }),
      ),
    ).toBe(true);
    expect(
      await addEventIfNew(
        delivery({ eventId: `WH-REPLAY-B-${transmissionId}`, transmissionId }),
      ),
    ).toBe(false);
  });

  it("never lets one unidentifiable delivery silence the next", async () => {
    const { addEventIfNew } = await openStore();
    // A body with no `id` stores a NULL payload_event_id, and SQLite counts
    // NULLs as distinct in a UNIQUE index. Both rows land — the alternative
    // would be one malformed delivery swallowing every later one.
    const base = `tx-noid-${Date.now()}`;
    const withoutId = (transmissionId: string): ReceivedEvent => ({
      ...delivery({ eventId: "ignored", transmissionId }),
      rawBody: JSON.stringify({ event_type: "PAYMENT.CAPTURE.COMPLETED" }),
    });
    expect(await addEventIfNew(withoutId(`${base}-1`))).toBe(true);
    expect(await addEventIfNew(withoutId(`${base}-2`))).toBe(true);
  });
});

describe("bounded storage for tunnel deliveries", () => {
  /** Fixed receipt times, so "oldest first" is a fact and not a race. */
  const stamp = (n: number) =>
    new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();

  /**
   * Rows the cap must never touch: they either carry an authenticity proof,
   * are still awaiting one, or arrived on loopback rather than off the
   * internet. Deliberately the OLDEST rows in the table, so "oldest first"
   * would evict them if the predicate were wrong.
   */
  const spared: Array<[string, EventVerification, DeliveryOrigin]> = [
    ["keep-verified", "verified", "tunnel"],
    ["keep-pending", "verification-pending", "tunnel"],
    ["keep-studio-signed", "studio-signed", "tunnel"],
    ["keep-polled", "polled", "local"],
    // Unverified, but it arrived on loopback — inside the trust boundary,
    // and not something an internet sender can flood Studio with.
    ["keep-local-unverified", "unverified", "local"],
  ];

  it("evicts the oldest unauthenticated tunnel rows and spares the rest", async () => {
    // Tested at a limit of 3 rather than the shipped 5000: the eviction
    // ORDER and the spared SET are the same claims at any limit, and 5000
    // single-row inserts are several seconds of runtime that prove nothing
    // extra. The shipped value is asserted on its own below.
    const { addEventIfNew, getEvent, pruneUnauthenticatedTunnelEvents } =
      await openStore();

    for (const [id, verification, origin] of spared) {
      await addEventIfNew(
        delivery({
          eventId: `WH-${id}`,
          transmissionId: id,
          verification,
          origin,
          receivedAt: stamp(0),
        }),
      );
    }

    // Five prunable tunnel deliveries, oldest first.
    for (let i = 0; i < 5; i++) {
      await addEventIfNew(
        delivery({
          eventId: `WH-FLOOD-${i}`,
          transmissionId: `flood-${i}`,
          verification: i % 2 === 0 ? "unverified" : "failed",
          origin: "tunnel",
          receivedAt: stamp(1 + i),
        }),
      );
    }

    expect(await pruneUnauthenticatedTunnelEvents(3)).toBe(2);

    // The two oldest went; the three newest stayed.
    expect(await getEvent("flood-0")).toBe(undefined);
    expect(await getEvent("flood-1")).toBe(undefined);
    expect(await getEvent("flood-2")).toBeDefined();
    expect(await getEvent("flood-3")).toBeDefined();
    expect(await getEvent("flood-4")).toBeDefined();

    // Nothing authentic, still-recoverable, or loopback-local was touched —
    // even though every one of them is older than the whole flood.
    for (const [id] of spared) {
      expect(await getEvent(id)).toBeDefined();
    }

    // At the limit already: pruning again removes nothing.
    expect(await pruneUnauthenticatedTunnelEvents(3)).toBe(0);
  });

  it("ships the documented cap, and an insert under it evicts nothing", async () => {
    const {
      addEventIfNew,
      getEvent,
      MAX_UNAUTHENTICATED_TUNNEL_EVENTS,
      getEventCount,
    } = await openStore();

    // The number SECURITY.md and the webhooks guide both quote.
    expect(MAX_UNAUTHENTICATED_TUNNEL_EVENTS).toBe(5000);

    // And the wiring: storing a prunable tunnel row runs the prune at that
    // shipped cap, which — far below it — must keep the row it just wrote and
    // every other row with it.
    const before = await getEventCount();
    expect(
      await addEventIfNew(
        delivery({
          eventId: `WH-UNDER-CAP-${Date.now()}`,
          transmissionId: "under-cap",
          verification: "unverified",
          origin: "tunnel",
          receivedAt: stamp(60),
        }),
      ),
    ).toBe(true);
    expect(await getEvent("under-cap")).toBeDefined();
    expect(await getEventCount()).toBe(before + 1);
  });
});
