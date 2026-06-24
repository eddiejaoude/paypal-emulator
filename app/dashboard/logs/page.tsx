import { getSyncRuns, getAllSyncMeta } from "@/lib/sync-store";
import type { SyncRun, SyncDataType } from "@/lib/sync-store";
import { fmtDateTimeFull, fmtDuration } from "@/lib/format";
import { StatCard } from "@/components/ui/stat-card";

const DATA_TYPE_LABELS: Record<SyncDataType, string> = {
  transactions: "Transactions",
  plans: "Plans",
  webhook_endpoints: "Webhook endpoints",
  webhook_events: "Webhook events",
};

// ─── Run row ─────────────────────────────────────────────────────────────────

function RunRow({ run }: { run: SyncRun }) {
  const isMock = run.kind === "mock_load";
  const total = Object.values(run.counts).reduce((s, n) => s + (n ?? 0), 0);
  const hasReal = !isMock && Object.keys(run.counts).length > 0;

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
      <td className="px-5 py-4 font-mono text-xs text-zinc-500">
        {fmtDuration(run.startedAt, run.finishedAt)}
      </td>
      <td className="px-5 py-4">
        {isMock ? (
          <span className="rounded border border-violet-900/50 bg-violet-950/30 px-2 py-0.5 font-mono text-xs text-violet-400">
            Sample data loaded
          </span>
        ) : run.success && hasReal ? (
          <div className="flex flex-wrap gap-2">
            {(Object.entries(run.counts) as [SyncDataType, number][]).map(
              ([type, count]) => (
                <span
                  key={type}
                  className="rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 font-mono text-xs text-zinc-400"
                >
                  {DATA_TYPE_LABELS[type]}: {count}
                </span>
              ),
            )}
            <span className="rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 font-mono text-xs text-zinc-500">
              Total: {total}
            </span>
          </div>
        ) : run.success ? (
          <span className="font-mono text-xs text-zinc-600">—</span>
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
        <p className="mt-1 text-sm text-zinc-500">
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
        <h2 className="mb-3 text-xs font-semibold uppercase tracking-widest text-zinc-600">
          Current snapshot
        </h2>
        <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
          {syncMeta.map((m) => (
            <div
              key={m.dataType}
              className="rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-3"
            >
              <p className="text-xs text-zinc-500">
                {DATA_TYPE_LABELS[m.dataType]}
              </p>
              <p className="mt-1 font-mono text-xl font-semibold text-zinc-50">
                {m.recordCount.toLocaleString()}
              </p>
              <p className="mt-0.5 text-xs text-zinc-600">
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
        <h2 className="mb-3 text-xs font-semibold uppercase tracking-widest text-zinc-600">
          Run history
        </h2>
        {runs.length === 0 ? (
          <div className="rounded-lg border border-dashed border-zinc-800 px-5 py-12 text-center">
            <p className="text-sm text-zinc-500">No sync runs yet.</p>
            <p className="mt-1 text-xs text-zinc-600">
              Click <span className="font-mono text-zinc-500">Sync</span> in the
              header to fetch your first batch of PayPal data.
            </p>
          </div>
        ) : (
          <div className="rounded-lg border border-zinc-800 bg-zinc-900">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-zinc-800">
                    <th className="px-5 py-3.5 text-left font-medium text-zinc-500">
                      Status
                    </th>
                    <th className="px-5 py-3.5 text-left font-medium text-zinc-500">
                      Started
                    </th>
                    <th className="px-5 py-3.5 text-left font-medium text-zinc-500">
                      Duration
                    </th>
                    <th className="px-5 py-3.5 text-left font-medium text-zinc-500">
                      Result
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800">
                  {runs.map((run) => (
                    <RunRow key={run.id} run={run} />
                  ))}
                </tbody>
              </table>
            </div>
            <div className="border-t border-zinc-800 px-5 py-3">
              <p className="text-xs text-zinc-600">
                {runs.length} runs recorded
              </p>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
