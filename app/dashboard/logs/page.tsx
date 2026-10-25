import {
  getSyncRuns,
  getAllSyncMeta,
  getSyncRunTotals,
  SYNC_DATA_TYPES,
} from "@/lib/sync-store";
import type { SyncRun, SyncDataType, SyncRunCounts } from "@/lib/sync-store";
import { SYNC_TRIGGER_LABEL } from "@/lib/sync-data-types";
import { getPaymentDataScope } from "@/lib/paypal";
import { fmtDateTimeFull, fmtDuration } from "@/lib/format";
import {
  paymentScopeDetail,
  snapshotHeading,
  syncRunTotalLabel,
  syncSuccessLabel,
  syncWindowNote,
} from "@/lib/dashboard-metrics";
import { StatCard } from "@/components/ui/stat-card";
import { EmptyRow } from "@/components/ui/empty-state";

import type { Metadata } from "next";
import { navLabel } from "@/components/layout/nav-items";
import { SectionLabel } from "@/components/ui/section-label";

export const metadata: Metadata = { title: navLabel("logs") };

const COUNT_LABELS: Record<keyof SyncRunCounts, string> = {
  transactions: "Transactions",
  plans: "Plans",
  webhook_endpoints: "Webhook endpoints",
  webhook_events: "Webhook events",
  removed: "Rows removed",
};

// ─── Run row ─────────────────────────────────────────────────────────────────

function RunRow({ run }: { run: SyncRun }) {
  const isMock = run.kind === "mock_load";
  const written = SYNC_DATA_TYPES.map(
    (type) => [type, run.counts[type]] as const,
  )
    .filter((entry): entry is [SyncDataType, number] => entry[1] !== undefined)
    .map(([type, count]) => ({ type, count }));
  // Rows this run DELETED, counted apart from the ones it wrote: folding a
  // deletion into "Total" would report it as data pulled.
  const removed = run.counts.removed ?? 0;
  const total = written.reduce((sum, entry) => sum + entry.count, 0);
  const hasReal = written.length > 0 && !isMock;

  return (
    <tr className="transition-colors hover:bg-zinc-800/40">
      <td className="px-5 py-4">
        <div className="flex items-center gap-2">
          <span
            className={`h-1.5 w-1.5 flex-shrink-0 rounded-full ${
              isMock
                ? "bg-violet-400"
                : run.success
                  ? "bg-green-400"
                  : "bg-red-400"
            }`}
          />
          <span
            className={`text-xs font-medium ${
              isMock
                ? "text-violet-400"
                : run.success
                  ? "text-green-400"
                  : "text-red-400"
            }`}
          >
            {isMock ? "Sample data" : run.success ? "Success" : "Failed"}
          </span>
        </div>
      </td>
      <td className="px-5 py-4 text-xs text-zinc-400">
        {fmtDateTimeFull(run.startedAt)}
      </td>
      {/* Who started it. An automatic run (a tab returning to view, a relay
          starting, the seed healing an empty store) is PayPal Emulator's own
          activity, not the developer pressing Sync again (#334). */}
      <td className="px-5 py-4 text-xs text-zinc-400">
        {SYNC_TRIGGER_LABEL[run.trigger]}
      </td>
      <td className="px-5 py-4 font-mono text-xs text-zinc-400">
        {fmtDuration(run.startedAt, run.finishedAt)}
      </td>
      <td className="px-5 py-4">
        {isMock ? (
          <span className="rounded border border-violet-900/50 bg-violet-950/30 px-2 py-0.5 font-mono text-xs text-violet-400">
            Sample data loaded
          </span>
        ) : hasReal ? (
          <div className="flex flex-wrap gap-2">
            {written.map(({ type, count }) => (
              <span
                key={type}
                className="rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 font-mono text-xs text-zinc-400"
              >
                {COUNT_LABELS[type]}: {count}
              </span>
            ))}
            <span className="rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 font-mono text-xs text-zinc-400">
              Total: {total}
            </span>
            {removed > 0 && (
              <span
                className="rounded border border-amber-900/50 bg-amber-950/40 px-2 py-0.5 font-mono text-xs text-amber-400"
                title="Stored payment rows this sync deleted and did not write back: usually because the sync window no longer covers them."
              >
                {COUNT_LABELS.removed}: {removed}
              </span>
            )}
            {/* A full sync attempts each data type independently, so a run
                can write three types and lose the fourth. The chips beside
                this message are what make such a run readable as PARTIAL:
                the error on its own (it names the types that failed) reads
                as a run that pulled nothing at all. */}
            {!run.success && (
              <span className="w-full font-mono text-xs text-red-400">
                {run.error ?? "Unknown error"}
              </span>
            )}
          </div>
        ) : run.success ? (
          // Words, not a lone dash: a dash in a cell reads as nothing at all
          // to assistive tech (#578).
          <span className="font-mono text-xs text-zinc-400">
            Nothing written
          </span>
        ) : (
          <span className="font-mono text-xs text-red-400">
            {run.error ?? "Unknown error"}
          </span>
        )}
      </td>
    </tr>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

/**
 * How many runs the table below lists. The counters above it are NOT derived
 * from this page — "all time" over the newest 100 rows was the Sync History
 * half of #4 — they come from a COUNT over the whole table.
 */
const RUNS_LISTED = 100;

export default async function SyncHistoryPage() {
  const [runs, syncMeta, totals, scope] = await Promise.all([
    getSyncRuns(RUNS_LISTED).catch(() => [] as SyncRun[]),
    getAllSyncMeta().catch(() => []),
    getSyncRunTotals().catch(() => ({ total: 0, succeeded: 0, failed: 0 })),
    getPaymentDataScope(),
  ]);

  const lastSync = syncMeta.find((m) => m.lastSynced)?.lastSynced ?? null;
  const lastSyncFull = lastSync ? fmtDateTimeFull(lastSync) : null;

  return (
    <div className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8">
      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">Sync History</h1>
        <p className="mt-1 text-sm text-zinc-400">
          A log of every sync run: when it happened, what was fetched, and
          whether it succeeded. {syncWindowNote(scope)}
        </p>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
        <StatCard
          label="Total syncs"
          value={totals.total.toLocaleString()}
          sub={syncRunTotalLabel(totals, RUNS_LISTED)}
          definition={`Every sync run ever recorded: counted in SQL over the whole sync_runs table, not off the ${RUNS_LISTED} rows listed below.`}
        />
        <StatCard
          label="Successful"
          value={totals.succeeded.toLocaleString()}
          sub={syncSuccessLabel(totals)}
          definition="Runs that finished without an error, over every recorded run."
        />
        <StatCard
          label="Failed"
          value={totals.failed.toLocaleString()}
          sub={
            totals.failed > 0
              ? "Check error column"
              : totals.total > 0
                ? "All clear"
                : "No runs yet"
          }
          definition="Runs that ended in an error, over every recorded run. A failed sync leaves the previously stored rows in place."
        />
        <StatCard
          label="Last synced"
          value={
            lastSyncFull
              ? (lastSyncFull.split(",")[0] ?? lastSyncFull)
              : "Never"
          }
          sub={lastSyncFull ?? "No data written yet"}
          definition={`When PayPal Emulator last wrote synced data. ${paymentScopeDetail(scope)}`}
        />
      </div>

      {/* Current data snapshot */}
      <section>
        <SectionLabel className="mb-3">{snapshotHeading(scope)}</SectionLabel>
        <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
          {syncMeta.map((m) => (
            <div
              key={m.dataType}
              className="rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-3"
            >
              <p className="text-xs text-zinc-400">
                {COUNT_LABELS[m.dataType]}
              </p>
              <p className="mt-1 font-mono text-xl font-semibold text-zinc-50">
                {m.recordCount.toLocaleString()}
              </p>
              <p className="mt-0.5 text-xs text-zinc-400">
                {m.lastSynced
                  ? `Last: ${fmtDateTimeFull(m.lastSynced)}`
                  : "Never synced"}
              </p>
            </div>
          ))}
        </div>
      </section>

      {/* Run history table */}
      <section>
        <SectionLabel className="mb-3">Run history</SectionLabel>
        <div className="rounded-lg border border-zinc-800 bg-zinc-900">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[48rem] text-sm">
              <thead>
                <tr className="border-b border-zinc-800">
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                    Status
                  </th>
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                    Started
                  </th>
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                    Trigger
                  </th>
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                    Duration
                  </th>
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                    Result
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800">
                {runs.length === 0 && (
                  <EmptyRow
                    colSpan={5}
                    message="No sync runs yet."
                    hint="Click Sync in the header to fetch your first batch of PayPal data."
                  />
                )}
                {runs.map((run) => (
                  <RunRow key={run.id} run={run} />
                ))}
              </tbody>
            </table>
          </div>
          <div className="border-t border-zinc-800 px-5 py-3">
            <p className="text-xs text-zinc-400">
              {totals.total > runs.length
                ? `Showing the ${runs.length} most recent of ${totals.total} runs recorded`
                : `${runs.length} ${runs.length === 1 ? "run" : "runs"} recorded`}
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}
