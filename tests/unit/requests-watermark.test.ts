/**
 * The unseen-request count and the watermark behind it — the storage half of
 * the API Requests badge.
 *
 * The badge claims "this many calls have been recorded since you last
 * looked", and the ways of getting that wrong are the ways of crying wolf:
 *
 *   • counting the row that sits exactly ON the mark, which is the row the
 *     developer was looking at when the page marked itself seen;
 *   • counting the seeded sample requests, which lib/sample-freshness.ts
 *     re-dates onto "now" every time the sample set goes stale — the same
 *     dozen fixtures would re-announce themselves after every day away;
 *   • letting a background tab's mark walk the watermark backwards and
 *     re-announce requests another tab has already shown.
 *
 * Runs against a real SQLite file, through the real store functions, because
 * every one of those failures lives in SQL rather than in TypeScript. The
 * cases run in order against one database: each starts from the state the
 * one before it left, which is also how a session runs.
 *
 * The store is reached through `await import`, as every database test here
 * does: the throwaway data dir has to be in place before the module graph
 * gets anywhere near lib/db (tests/support/temp-data-dir.ts).
 */
import { describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { MOCK_REQUEST_ID_PREFIX } from "@/lib/sample-ids";
import type { ApiLogEntry } from "@/lib/api-log-store";

tempDataDir("requests-watermark", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

/** A mark from before this database existed, for the backwards case. */
const LONG_AGO = "2026-01-05T09:00:00.000Z";

/**
 * One millisecond after `iso` — the earliest instant that counts as "after
 * the mark".
 *
 * Derived from the mark rather than read off the clock: a row stamped with
 * `new Date()` in the same millisecond the watermark was written is on the
 * mark, not after it, so a clock-based fixture makes the strictly-after rule
 * decide the test result once every few runs.
 */
function justAfter(iso: string): string {
  return new Date(Date.parse(iso) + 1).toISOString();
}

function recorded(
  over: Partial<ApiLogEntry> & { createdAt: string },
): ApiLogEntry {
  return {
    id: "REQ-1",
    method: "POST",
    path: "/v2/checkout/orders",
    status: 201,
    durationMs: 42,
    target: "emulator",
    requestHeaders: { "content-type": "application/json" },
    requestBody: "{}",
    responseBody: "{}",
    ...over,
  };
}

describe("the API requests watermark", () => {
  it("starts at the moment the database is created, and counts nothing", async () => {
    const { getRequestsSeenAt, countApiLogsSince } =
      await import("@/lib/api-log-store");

    const seenAt = await getRequestsSeenAt();
    expect(seenAt, "ensureSchema seeds the watermark row").toMatch(
      /^20\d\d-\d\d-\d\dT/,
    );
    // No rows at all: a fresh install has recorded nothing, so the badge has
    // nothing to say. The COUNT must answer 0 rather than NULL.
    expect(await countApiLogsSince(seenAt)).toBe(0);
  });

  it("counts what was recorded after the mark, and not the row on it", async () => {
    const { addApiLog, countApiLogsSince, getRequestsSeenAt } =
      await import("@/lib/api-log-store");
    const seenAt = await getRequestsSeenAt();
    expect(seenAt).not.toBeNull();

    // The boundary is strictly-after, and it is not academic: the page marks
    // itself seen at the instant it renders, and a request recorded in that
    // same millisecond is one the developer is looking at.
    await addApiLog(recorded({ id: "REQ-ON-MARK", createdAt: seenAt ?? "" }));
    await addApiLog(
      recorded({ id: "REQ-AFTER", createdAt: justAfter(seenAt ?? "") }),
    );

    expect(await countApiLogsSince(seenAt)).toBe(1);
  });

  it("ignores the seeded sample requests, whatever they are dated", async () => {
    const { addApiLog, countApiLogsSince, getRequestsSeenAt } =
      await import("@/lib/api-log-store");
    const seenAt = await getRequestsSeenAt();

    // What refreshSampleTimestamps does to this table: shift every sample
    // row's created_at onto "now" (lib/sample-freshness.ts). A fixture has
    // not arrived, so the count is unchanged by it.
    await addApiLog(
      recorded({
        id: `${MOCK_REQUEST_ID_PREFIX}001`,
        createdAt: justAfter(seenAt ?? ""),
      }),
    );

    expect(await countApiLogsSince(seenAt)).toBe(1);
  });

  it("clears when the page is marked as seen", async () => {
    const { countApiLogsSince, getRequestsSeenAt, markRequestsSeen } =
      await import("@/lib/api-log-store");

    await markRequestsSeen();
    expect(await countApiLogsSince(await getRequestsSeenAt())).toBe(0);
  });

  it("only ever moves forward, so a stale tab cannot re-announce requests", async () => {
    const { getRequestsSeenAt, markRequestsSeen } =
      await import("@/lib/api-log-store");

    const current = await getRequestsSeenAt();
    await markRequestsSeen(LONG_AGO);
    expect(await getRequestsSeenAt()).toBe(current);
  });

  it("counts a request recorded after the last visit", async () => {
    const { addApiLog, getRequestsSeenAt, getUnseenRequestCount } =
      await import("@/lib/api-log-store");
    const seenAt = await getRequestsSeenAt();

    // The whole feature in one line: the developer's app calls through the
    // proxy while they are on another page, and the rail has a number.
    await addApiLog(
      recorded({ id: "REQ-NEW", createdAt: justAfter(seenAt ?? "") }),
    );

    expect(await getUnseenRequestCount()).toBe(1);
  });
});
