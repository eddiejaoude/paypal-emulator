import "server-only";

import { getDb } from "./db";
import {
  bucketStart,
  healthWindowRanges,
  HEALTH_RETENTION_MS,
  type HealthHistory,
  type HealthMetric,
  type HealthSample,
  type HealthWindow,
  type WindowCounts,
} from "./health-history";

/**
 * The storage half of the health history (#353): one row per bucket, metric
 * and outcome in the current environment's `health_buckets` table, and the
 * read the Health page renders. What a row means is lib/health-history.ts.
 */

const METRICS: readonly HealthMetric[] = [
  "api",
  "api-latency",
  "verification",
  "forward-policy",
  "handler",
];

/**
 * Add samples to their buckets, and drop every bucket past retention.
 *
 * The delete rides along with every write rather than on a timer: it is a
 * range on the leading column of the primary key, so it finds nothing to do
 * almost every time and costs one index probe to learn that. A history no
 * one writes to keeps its old buckets until the next write, which is when
 * anyone could next read a different answer from it.
 *
 * Observation must never break what it observes, the trade every recording
 * write in the proxy route and the webhook store already makes: a failed
 * write is logged at warn level, with its cause, and the call or delivery
 * goes on. The history is then short by these samples, which is the honest
 * consequence of not recording them.
 */
export async function recordHealthSamples(
  samples: readonly HealthSample[],
  nowMs: number = Date.now(),
): Promise<void> {
  if (samples.length === 0) return;
  try {
    const db = await getDb();
    await db.batch(
      [
        ...samples.map((sample) => ({
          sql: `INSERT INTO health_buckets
                  (bucket_start, metric, outcome, count)
                VALUES (?, ?, ?, 1)
                ON CONFLICT (bucket_start, metric, outcome)
                DO UPDATE SET count = count + 1`,
          args: [
            bucketStart(Date.parse(sample.at)),
            sample.metric,
            sample.outcome,
          ],
        })),
        {
          sql: `DELETE FROM health_buckets WHERE bucket_start < ?`,
          args: [bucketStart(nowMs - HEALTH_RETENTION_MS)],
        },
      ],
      "write",
    );
  } catch (error) {
    console.warn(
      "%s",
      `[paypal-emulator] Could not record ${samples.length} health ` +
        `${samples.length === 1 ? "sample" : "samples"}; the Health page ` +
        "history is short by them.",
      error,
    );
  }
}

/**
 * Every metric's counts in the selected window and the one before it, in one
 * read: a range scan of the primary key over both windows, summed per
 * metric and outcome.
 */
export async function getHealthHistory(
  window: HealthWindow,
  nowMs: number = Date.now(),
): Promise<HealthHistory> {
  const ranges = healthWindowRanges(window, nowMs);
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT metric, outcome,
                 SUM(CASE WHEN bucket_start >= ? THEN count ELSE 0 END)
                   AS current,
                 SUM(CASE WHEN bucket_start < ? THEN count ELSE 0 END)
                   AS previous
            FROM health_buckets
           WHERE bucket_start >= ? AND bucket_start < ?
           GROUP BY metric, outcome`,
    args: [
      ranges.current.from,
      ranges.current.from,
      ranges.previous.from,
      ranges.current.to,
    ],
  });
  const metrics: Record<HealthMetric, WindowCounts> = {
    api: { current: {}, previous: {} },
    "api-latency": { current: {}, previous: {} },
    verification: { current: {}, previous: {} },
    "forward-policy": { current: {}, previous: {} },
    handler: { current: {}, previous: {} },
  };
  for (const row of result.rows) {
    // A metric this build does not know (a newer PayPal Emulator wrote the file) is
    // skipped rather than given a slot of its own.
    const metric = METRICS.find((known) => known === String(row.metric));
    if (!metric) continue;
    const counts = metrics[metric];
    const outcome = String(row.outcome);
    const current = Number(row.current ?? 0);
    const previous = Number(row.previous ?? 0);
    if (current > 0) counts.current[outcome] = current;
    if (previous > 0) counts.previous[outcome] = previous;
  }
  return { window, ranges, metrics };
}
