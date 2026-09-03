import Link from "next/link";
import type { CoverageReport, CoverageRow } from "@/lib/coverage";
import { fmtDateTimeMedium } from "@/lib/format";

/**
 * Handler coverage panel — which event types the developer's webhook handler
 * has proven it can process (returned 2xx for), which it rejects, and which
 * it has never even seen. Server component: pure presentation of a
 * CoverageReport.
 */

const STATUS_CHIP: Record<CoverageRow["status"], string> = {
  covered: "border-green-900/50 bg-green-950/40 text-green-400",
  failing: "border-red-900/50 bg-red-950/40 text-red-400",
  unforwarded: "border-amber-900/50 bg-amber-950/40 text-amber-400",
  blocked: "border-orange-900/50 bg-orange-950/40 text-orange-400",
  never: "border-zinc-700 bg-zinc-800 text-zinc-400",
};

const STATUS_LABEL: Record<CoverageRow["status"], string> = {
  covered: "Covered",
  failing: "Failing",
  unforwarded: "Not forwarded",
  blocked: "Blocked",
  never: "Never seen",
};

function StatusDetail({ row }: { row: CoverageRow }) {
  switch (row.status) {
    case "covered":
      return (
        <span className="text-xs text-zinc-400">
          Accepted {row.accepted}× · last{" "}
          {row.lastAcceptedAt ? fmtDateTimeMedium(row.lastAcceptedAt) : "—"}
        </span>
      );
    case "failing":
      return (
        <span className="text-xs text-red-400">
          Delivered {row.attempted}× — your handler never returned 2xx
        </span>
      );
    case "unforwarded":
      return (
        <span className="text-xs text-amber-400/90">
          Seen {row.seen}× but never delivered — nothing of this type was ever
          offered to your handler
        </span>
      );
    case "blocked":
      return (
        <span className="text-xs text-orange-400/90">
          {row.blocked}× refused by Studio — signature verification failed, so
          your handler never saw them
        </span>
      );
    case "never":
      return row.simulatable ? (
        <Link
          href={`/dashboard/sandbox?simulate=${encodeURIComponent(row.type)}`}
          className="text-xs text-blue-400 underline underline-offset-2 hover:text-blue-300"
        >
          Simulate one from the Sandbox →
        </Link>
      ) : (
        <span className="text-xs text-zinc-400">{row.hint}</span>
      );
  }
}

export function HandlerCoverage({
  report,
  hasForwardTarget,
}: {
  report: CoverageReport;
  hasForwardTarget: boolean;
}) {
  const { rows, coveredCount, trackedCount, untracked } = report;
  const criticalGaps = rows.filter(
    (r) => r.critical && r.status !== "covered",
  ).length;

  // Rendered as the Webhooks page's right rail (~380px from xl), so each row
  // stacks vertically — type + chip on one line, description and detail
  // underneath — instead of the two-column row layout a full-width panel
  // would use.
  return (
    <section>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h2 className="text-xs font-semibold uppercase tracking-widest text-zinc-400">
          Handler Coverage
        </h2>
        {/* Without a forward target every verdict would be a gap Studio
            created itself, so it reports nothing rather than 20 red rows and
            a critical-gap count the developer cannot act on from here. */}
        {hasForwardTarget ? (
          <span
            className={`text-xs ${criticalGaps > 0 ? "text-red-400" : "text-green-400"}`}
          >
            {coveredCount} of {trackedCount} event types covered
            {criticalGaps > 0 ? ` · ${criticalGaps} critical gaps` : ""}
          </span>
        ) : (
          <span className="text-xs text-zinc-400">Not measured yet</span>
        )}
      </div>

      {!hasForwardTarget ? (
        <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-4">
          <p className="text-xs text-zinc-400">
            Coverage needs somewhere to deliver. Set STUDIO_FORWARD_URL in .env
            to your handler, then capture an order from the Sandbox.
          </p>
          <Link
            href="/dashboard/settings"
            className="mt-2 inline-block text-xs text-blue-400 underline underline-offset-2 hover:text-blue-300"
          >
            Open Settings →
          </Link>
        </div>
      ) : (
        <div className="rounded-lg border border-zinc-800 bg-zinc-900">
          <div className="border-b border-zinc-800 px-4 py-3">
            <p className="text-xs text-zinc-400">
              Measured against real deliveries to your forward target — an event
              type counts as covered once your handler has returned 2xx for it.
              Seeded sample events don&apos;t count.
            </p>
          </div>
          <ul className="divide-y divide-zinc-800">
            {rows.map((row) => (
              <li key={row.type} className="px-4 py-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate font-mono text-xs font-medium text-zinc-300">
                    {row.type}
                  </span>
                  <span
                    className={`flex-shrink-0 rounded border px-2 py-0.5 text-[11px] font-medium ${STATUS_CHIP[row.status]}`}
                  >
                    {STATUS_LABEL[row.status]}
                  </span>
                </div>
                <p className="mt-0.5 text-xs text-zinc-400">
                  {row.description}
                  {row.critical && (
                    // Red only while it's a GAP: the badge marks importance, the
                    // chip marks state — a covered critical type is fine and
                    // must not read as an alarm.
                    <span
                      className={`ml-1.5 rounded border px-1.5 py-0.5 text-[10px] ${
                        row.status === "covered"
                          ? "border-zinc-700 bg-zinc-800 text-zinc-400"
                          : "border-red-900/60 bg-red-950/40 text-red-400"
                      }`}
                      title={
                        row.status === "covered"
                          ? "Critical for money handling — and covered"
                          : "Missing this event breaks money handling"
                      }
                    >
                      critical
                    </span>
                  )}
                </p>
                <div className="mt-1">
                  <StatusDetail row={row} />
                </div>
              </li>
            ))}
          </ul>
          {untracked.length > 0 && (
            <div className="border-t border-zinc-800 px-4 py-3">
              <p className="text-xs text-zinc-400">
                Also seen:{" "}
                {untracked.map((u, i) => (
                  <span key={u.type} className="font-mono">
                    {u.type}
                    {u.accepted > 0 ? " ✓" : ""}
                    {i < untracked.length - 1 ? ", " : ""}
                  </span>
                ))}
              </p>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
