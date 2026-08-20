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
  never: "border-zinc-700 bg-zinc-800 text-zinc-400",
};

const STATUS_LABEL: Record<CoverageRow["status"], string> = {
  covered: "Covered",
  failing: "Failing",
  unforwarded: "Not forwarded",
  never: "Never seen",
};

function StatusDetail({ row }: { row: CoverageRow }) {
  switch (row.status) {
    case "covered":
      return (
        <span className="text-xs text-zinc-500">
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
          Seen {row.total}× but never delivered — set STUDIO_FORWARD_URL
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
        <span className="text-xs text-zinc-500">
          Reactivate a suspended subscriber to fire it
        </span>
      );
  }
}

export function HandlerCoverage({ report }: { report: CoverageReport }) {
  const { rows, coveredCount, trackedCount, untracked } = report;
  const criticalGaps = rows.filter(
    (r) => r.critical && r.status !== "covered",
  ).length;

  return (
    <section>
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-xs font-semibold uppercase tracking-widest text-zinc-500">
          Handler Coverage
        </h2>
        <span
          className={`text-xs ${criticalGaps > 0 ? "text-amber-400" : "text-green-400"}`}
        >
          {coveredCount} of {trackedCount} event types covered
          {criticalGaps > 0 ? ` · ${criticalGaps} critical gaps` : ""}
        </span>
      </div>

      <div className="rounded-lg border border-zinc-800 bg-zinc-900">
        <div className="border-b border-zinc-800 px-5 py-3">
          <p className="text-xs text-zinc-500">
            Measured against real deliveries to your forward target — an event
            type counts as covered once your handler has returned 2xx for it.
            Seeded sample events don&apos;t count.
          </p>
        </div>
        <ul className="divide-y divide-zinc-800">
          {rows.map((row) => (
            <li
              key={row.type}
              className="flex items-center justify-between gap-4 px-5 py-3"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-xs font-medium text-zinc-300">
                    {row.type}
                  </span>
                  {row.critical && (
                    <span
                      className="rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400"
                      title="Missing this event breaks money handling"
                    >
                      critical
                    </span>
                  )}
                </div>
                <p className="mt-0.5 text-xs text-zinc-500">
                  {row.description}
                </p>
              </div>
              <div className="flex flex-shrink-0 flex-col items-end gap-1">
                <span
                  className={`rounded border px-2 py-0.5 text-[11px] font-medium ${STATUS_CHIP[row.status]}`}
                >
                  {STATUS_LABEL[row.status]}
                </span>
                <StatusDetail row={row} />
              </div>
            </li>
          ))}
        </ul>
        {untracked.length > 0 && (
          <div className="border-t border-zinc-800 px-5 py-3">
            <p className="text-xs text-zinc-500">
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
    </section>
  );
}
