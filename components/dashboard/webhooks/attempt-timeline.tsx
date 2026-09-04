/**
 * Every delivery attempt Studio made for one event, newest first as stored:
 * status, latency, target and error. Presentational — the drawer fetches the
 * event that owns them.
 */

import type { WebhookDeliveryAttempt } from "@/types";
import { fmtTimeWithSeconds, httpStatusClass } from "@/lib/format";
import { deliveryAttemptKey, withKeys } from "@/lib/list-keys";

// ─── Delivery attempt timeline ────────────────────────────────────────────────

export function AttemptTimeline({
  attempts,
}: {
  attempts: WebhookDeliveryAttempt[];
}) {
  return (
    <div className="space-y-3">
      {withKeys(attempts, deliveryAttemptKey).map(({ key, row: a }, i) => (
        <div key={key} className="flex items-start gap-3">
          {/* Dot + line */}
          <div className="flex flex-col items-center">
            <div
              className={`h-2 w-2 rounded-full mt-0.5 ${
                a.httpStatus >= 200 && a.httpStatus < 300
                  ? "bg-green-400"
                  : "bg-red-400"
              }`}
            />
            {i < attempts.length - 1 && (
              <div className="w-px flex-1 bg-zinc-800 mt-1 min-h-[20px]" />
            )}
          </div>

          {/* Content */}
          <div className="flex-1 min-w-0 pb-2">
            <div className="flex items-center justify-between">
              <span
                className={`font-mono text-xs font-semibold ${httpStatusClass(a.httpStatus)}`}
              >
                HTTP {a.httpStatus}
              </span>
              <span className="font-mono text-xs text-zinc-400">
                {a.latencyMs}ms
              </span>
            </div>
            <p className="mt-0.5 font-mono text-xs text-zinc-400 truncate">
              {a.url}
            </p>
            {a.error && (
              <p className="mt-1 text-xs text-red-400 truncate">{a.error}</p>
            )}
            <p className="mt-0.5 text-xs text-zinc-400">
              {fmtTimeWithSeconds(a.timestamp)}
            </p>
          </div>
        </div>
      ))}
    </div>
  );
}
