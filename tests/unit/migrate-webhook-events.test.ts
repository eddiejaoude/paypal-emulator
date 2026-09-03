/**
 * Schema migration for the webhook_events table — the upgrade path for
 * databases that already exist on a developer's machine.
 *
 * Two shapes land here and both must survive `ensureSchema()`:
 *
 *   1. RELEASED — the pre-item-#3 table: no forward_block_reason, no origin,
 *      no processing history.
 *   2. DRAFT — the unreleased intermediate that added forward_block_reason
 *      and a `processed INTEGER NOT NULL DEFAULT 0` flag. That flag cannot
 *      express "unknown", so the current schema replaces it with a nullable
 *      processed_state; rows written under the draft must NOT be reported as
 *      "not applied" on the strength of a default nobody chose.
 *
 * What is asserted is not just "the columns appeared" but the two things that
 * actually matter: stored history is preserved byte for byte, and the RETRY
 * POLICY reaches the right verdict for a migrated row — a pre-upgrade `failed`
 * delivery has a NULL block reason, so anything that trusted that column
 * instead of recomputing would forward a forged payload.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient, type Client } from "@libsql/client";
import { mkdtempSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";

const dir = mkdtempSync(`${tmpdir()}/studio-we-migrate-`);
// lib/db.ts joins STUDIO_DATA_DIR onto cwd, so hand it a relative path.
process.env.STUDIO_DATA_DIR = relative(process.cwd(), dir);
process.env.PAYPAL_ENVIRONMENT = "offline";
delete process.env.PAYPAL_CLIENT_ID;
delete process.env.PAYPAL_CLIENT_SECRET;

/** The released pre-item-#3 table, copied verbatim from the shipped schema. */
const RELEASED_SCHEMA = `CREATE TABLE webhook_events (
        id           TEXT PRIMARY KEY,
        type         TEXT NOT NULL,
        received_at  TEXT NOT NULL,
        headers      TEXT NOT NULL DEFAULT '{}',
        raw_body     TEXT NOT NULL DEFAULT '',
        forwarded    INTEGER NOT NULL DEFAULT 0,
        attempts     TEXT NOT NULL DEFAULT '[]',
        verification TEXT NOT NULL DEFAULT 'unverified'
      )`;

/** The unreleased draft: block reason + a NOT NULL processed flag. */
const DRAFT_SCHEMA = `CREATE TABLE webhook_events (
        id           TEXT PRIMARY KEY,
        type         TEXT NOT NULL,
        received_at  TEXT NOT NULL,
        headers      TEXT NOT NULL DEFAULT '{}',
        raw_body     TEXT NOT NULL DEFAULT '',
        forwarded    INTEGER NOT NULL DEFAULT 0,
        attempts     TEXT NOT NULL DEFAULT '[]',
        verification TEXT NOT NULL DEFAULT 'unverified',
        forward_block_reason TEXT,
        processed    INTEGER NOT NULL DEFAULT 0
      )`;

const ATTEMPT = JSON.stringify([
  {
    timestamp: "2026-08-01T10:00:00.000Z",
    targetUrl: "http://localhost:3000/api/webhooks/paypal",
    status: 200,
    latencyMs: 31,
  },
]);

/**
 * One row per verification state Studio can hold, delivered and not, so the
 * migration is judged on the whole space rather than the happy path.
 */
const ROWS: Array<{
  id: string;
  verification: string;
  forwarded: number;
  attempts: string;
}> = [
  // Forged/tampered, and the old code forwarded it before the policy existed.
  {
    id: "old-failed-delivered",
    verification: "failed",
    forwarded: 1,
    attempts: ATTEMPT,
  },
  { id: "old-failed", verification: "failed", forwarded: 0, attempts: "[]" },
  {
    id: "old-unverified",
    verification: "unverified",
    forwarded: 0,
    attempts: "[]",
  },
  {
    id: "old-verified",
    verification: "verified",
    forwarded: 1,
    attempts: ATTEMPT,
  },
  { id: "old-polled", verification: "polled", forwarded: 1, attempts: ATTEMPT },
];

async function seedLegacyFile(path: string, schema: string): Promise<void> {
  const db = createClient({ url: `file:${path}` });
  await db.execute(schema);
  const draft = schema === DRAFT_SCHEMA;
  for (const row of ROWS) {
    await db.execute({
      sql: draft
        ? `INSERT INTO webhook_events
             (id, type, received_at, headers, raw_body, forwarded, attempts,
              verification, forward_block_reason, processed)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0)`
        : `INSERT INTO webhook_events
             (id, type, received_at, headers, raw_body, forwarded, attempts,
              verification)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        row.id,
        "PAYMENT.CAPTURE.COMPLETED",
        "2026-08-01T10:00:00.000Z",
        JSON.stringify({ "paypal-transmission-id": row.id }),
        // A realistic capture body: the resource ids in here are what the
        // migration has to lift into columns, since nothing re-parses it.
        JSON.stringify({
          id: `WH-${row.id}`,
          event_type: "PAYMENT.CAPTURE.COMPLETED",
          resource_type: "capture",
          resource: {
            id: `CAP-${row.id}`,
            supplementary_data: { related_ids: { order_id: `ORD-${row.id}` } },
          },
        }),
        row.forwarded,
        row.attempts,
        row.verification,
      ],
    });
  }
  db.close();
}

beforeAll(async () => {
  // offline.db holds the RELEASED shape, sandbox.db the DRAFT shape, so one
  // test file can exercise both upgrade paths against the real open path.
  await seedLegacyFile(join(dir, "offline.db"), RELEASED_SCHEMA);
  await seedLegacyFile(join(dir, "sandbox.db"), DRAFT_SCHEMA);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Open through the real code path (which runs ensureSchema), twice. */
async function migratedRows(env: "offline" | "sandbox") {
  const { getDbForEnv, ensureSchema } = await import("@/lib/db");
  const db: Client = await getDbForEnv(env);
  // Idempotency: running the whole migration again must change nothing.
  await ensureSchema(db);
  await ensureSchema(db);
  const { withDbEnv } = await import("@/lib/db");
  const { getEvents } = await import("@/lib/webhook-store");
  const events = await withDbEnv(env, () => getEvents());
  return new Map(events.map((e) => [e.id, e]));
}

describe.each([
  ["released pre-item-#3 database", "offline" as const],
  ["unreleased draft database", "sandbox" as const],
])("ensureSchema on a %s", (_label, env) => {
  it("preserves every stored row and its delivery history", async () => {
    const rows = await migratedRows(env);
    expect(rows.size).toBe(ROWS.length);

    // Never rewrite whether an old event was actually delivered.
    expect(rows.get("old-failed-delivered")?.forwarded).toBe(true);
    expect(rows.get("old-failed-delivered")?.attempts).toHaveLength(1);
    expect(rows.get("old-failed-delivered")?.attempts[0].status).toBe(200);
    expect(rows.get("old-failed-delivered")?.attempts[0].latencyMs).toBe(31);
    expect(rows.get("old-failed")?.forwarded).toBe(false);
    expect(rows.get("old-failed")?.attempts).toEqual([]);

    // Verification states survive untouched.
    expect(rows.get("old-failed")?.verification).toBe("failed");
    expect(rows.get("old-unverified")?.verification).toBe("unverified");
    expect(rows.get("old-verified")?.verification).toBe("verified");
    expect(rows.get("old-polled")?.verification).toBe("polled");
  });

  it("reads migrated rows as unknown origin with unknown processing history", async () => {
    const rows = await migratedRows(env);
    for (const row of ROWS) {
      const stored = rows.get(row.id);
      // Studio never recorded where these came from...
      expect(stored?.origin).toBe("unknown");
      // ...nor whether it applied them. Not false — unknown.
      expect(stored?.processed).toBeNull();
    }
  });

  it("leaves the pre-upgrade block reason NULL, so the retry path cannot lean on it", async () => {
    const rows = await migratedRows(env);
    for (const row of ROWS) {
      expect(rows.get(row.id)?.forwardBlockReason).toBeNull();
    }
  });

  it("adds the event-id dedupe index without rejecting the file it upgrades", async () => {
    // The UNIQUE index is the new dedupe gate, and it has to be creatable on
    // a database that predates the column. It is: every migrated row keeps
    // payload_event_id NULL, and SQLite counts NULLs as distinct — so a file
    // full of legacy rows (several of which share nothing but a NULL here)
    // cannot make the CREATE UNIQUE INDEX fail and take ensureSchema with it.
    await migratedRows(env);
    const { getDbForEnv } = await import("@/lib/db");
    const db: Client = await getDbForEnv(env);

    const nulls = await db.execute(
      `SELECT COUNT(*) AS n FROM webhook_events WHERE payload_event_id IS NULL`,
    );
    expect(Number(nulls.rows[0].n)).toBe(ROWS.length);

    const indexes = await db.execute(
      `SELECT name FROM sqlite_master
        WHERE type = 'index' AND name = 'idx_we_payload_event_id'`,
    );
    expect(indexes.rows).toHaveLength(1);
  });

  it("backfills the resource ids out of the stored bodies", async () => {
    // Reads no longer parse raw_body for these, so a legacy row whose ids
    // only ever existed inside its body would otherwise come back blank —
    // and every timeline that matches on them would silently lose it.
    const rows = await migratedRows(env);
    for (const row of ROWS) {
      const stored = rows.get(row.id);
      expect(stored?.resourceId).toBe(`CAP-${row.id}`);
      expect(stored?.resourceType).toBe("capture");
      expect(stored?.relatedOrderId).toBe(`ORD-${row.id}`);
      // Nothing in these bodies is a subscription payment.
      expect(stored?.relatedSubscriptionId).toBeUndefined();
    }
  });

  it("keeps migrated failed deliveries blocked, and safe states retryable", async () => {
    const rows = await migratedRows(env);
    const { decideForward } = await import("@/lib/webhook-policy");
    const decide = (id: string, overrideActive = false) => {
      const stored = rows.get(id)!;
      return decideForward({
        verification: stored.verification ?? "unverified",
        origin: stored.origin ?? "unknown",
        overrideActive,
      });
    };

    // The hole this closes: a NULL block reason must not mean "allowed".
    expect(decide("old-failed")).toMatchObject({
      forward: false,
      blockReason: "signature-failed",
    });
    expect(decide("old-failed-delivered")).toMatchObject({
      forward: false,
      blockReason: "signature-failed",
    });
    // Unknown origin is not loopback: an unverified legacy row fails closed.
    expect(decide("old-unverified")).toMatchObject({
      forward: false,
      blockReason: "unverified-unknown-origin",
    });

    // Authentic deliveries stay retryable.
    expect(decide("old-verified").forward).toBe(true);
    expect(decide("old-polled").forward).toBe(true);

    // The development bypass lifts only what it is allowed to lift.
    expect(decide("old-failed", true)).toMatchObject({
      forward: true,
      overridden: true,
      blockReason: "signature-failed",
    });
  });
});
