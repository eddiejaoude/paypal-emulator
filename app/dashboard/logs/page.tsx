import { getSyncRuns, getAllSyncMeta } from "@/lib/sync-store";
import type { SyncRun, SyncDataType, SyncRunCounts } from "@/lib/sync-store";
import { fmtDateTimeFull, fmtDuration } from "@/lib/format";
import { StatCard } from "@/components/ui/stat-card";
import { EmptyRow } from "@/components/ui/empty-state";

const COUNT_LABELS: Record<keyof SyncRunCounts, string> = {
  transactions: "Transactions",
  plans: "Plans",
  webhook_endpoints: "Webhook endpoints",
  webhook_events: "Webhook events",
  removed: "Rows removed",
};

/**
 * The four data types, in the order they are written. `removed` is not one of
 * them — it is a deletion, and it is chipped separately below.
 */
const DATA_TYPES: SyncDataType[] = [
  "transactions",
  "plans",
  "webhook_endpoints",
  "webhook_events",
];

// ─── Run row ─────────────────────────────────────────────────────────────────

function RunRow({ run }: { run: SyncRun }) {
  const isMock = run.kind === "mock_load";
  const written = DATA_TYPES.map((type) => [type, run.counts[type]] as const)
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
            {isMock ? "Mock data" : run.success ? "Success" : "Failed"}
          </span>
        </div>
      </td>
      <td className="px-5 py-4 text-xs text-zinc-400">
        {fmtDateTimeFull(run.startedAt)}
      </td>
      <td className="px-5 py-4 font-mono text-xs text-zinc-400">
        {fmtDuration(run.startedAt, run.finishedAt)}
      </td>
      <td className="px-5 py-4">
        {isMock ? (
          <span className="rounded border border-violet-900/50 bg-violet-950/30 px-2 py-0.5 font-mono text-xs text-violet-400">
            Sample data loaded
          </span>
        ) : run.success && hasReal ? (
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
                title="Stored payment rows this sync deleted and did not write back — usually because the sync window no longer covers them."
              >
                {COUNT_LABELS.removed}: {removed}
              </span>
            )}
          </div>
        ) : run.success ? (
          <span className="font-mono text-xs text-zinc-400">—</span>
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

export default async function SyncHistoryPage() {
  const [runs, syncMeta] = await Promise.all([
    getSyncRuns(100).catch(() => [] as SyncRun[]),
    getAllSyncMeta().catch(() => []),
  ]);

  const successRuns = runs.filter((r) => r.success);
  const failedRuns = runs.filter((r) => !r.success);
  const lastSync = syncMeta.find((m) => m.lastSynced)?.lastSynced ?? null;

  return (
    <div className="flex flex-col gap-8 p-8">
      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">Sync History</h1>
        <p className="mt-1 text-sm text-zinc-400">
          A log of every sync run — when it happened, what was fetched, and
          whether it succeeded.
        </p>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
        <StatCard
          label="Total syncs"
          value={runs.length.toString()}
          sub="All time"
        />
        <StatCard
          label="Successful"
          value={successRuns.length.toString()}
          sub={`${runs.length > 0 ? Math.round((successRuns.length / runs.length) * 100) : 0}% success rate`}
        />
        <StatCard
          label="Failed"
          value={failedRuns.length.toString()}
          sub={failedRuns.length > 0 ? "Check error column" : "All clear"}
        />
        <StatCard
          label="Last synced"
          value={lastSync ? fmtDateTimeFull(lastSync).split(",")[0] : "—"}
          sub={lastSync ? fmtDateTimeFull(lastSync) : "Never synced"}
        />
      </div>

      {/* Current data snapshot */}
      <section>
        <h2 className="mb-3 text-xs font-semibold uppercase tracking-widest text-zinc-400">
          Current snapshot
        </h2>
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
        <h2 className="mb-3 text-xs font-semibold uppercase tracking-widest text-zinc-400">
          Run history
        </h2>
        <div className="rounded-lg border border-zinc-800 bg-zinc-900">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-zinc-800">
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                    Status
                  </th>
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                    Started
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
                    colSpan={4}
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
            <p className="text-xs text-zinc-400">{runs.length} runs recorded</p>
          </div>
        </div>
      </section>
    </div>
  );
}
