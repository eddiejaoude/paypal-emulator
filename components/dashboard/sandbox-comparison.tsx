"use client";

import { useState, useTransition } from "react";
import {
  checkAllSandboxProfiles,
  checkSandboxProfile,
  syncAllSandboxProfiles,
  syncSandboxProfile,
  type SandboxComparisonResult,
  type SandboxSyncOutcome,
} from "@/app/actions/sync";
import { switchCredentialProfile } from "@/app/actions/credentials";
import { Button } from "@/components/ui/button";
import { COMPARISON_LABELS } from "@/lib/sandbox-comparison";
import { fmtDateTimeMedium } from "@/lib/format";
import { SYNC_DATA_TYPES, type SyncDataType } from "@/lib/sync-data-types";
import type { SandboxLocalSummary } from "@/lib/sandbox-overview";

const TYPE_LABELS: Record<SyncDataType, string> = {
  transactions: "Transactions",
  plans: "Plans",
  webhook_endpoints: "Webhook endpoints",
  webhook_events: "PayPal delivery count",
};

function resultState(
  result: SandboxComparisonResult | undefined,
  key: "transactions" | "plans" | "webhookEndpoints",
): string {
  if (!result) return "Not checked";
  if (!result.success) return "Check failed";
  const comparison = result[key];
  return comparison ? COMPARISON_LABELS[comparison.state] : "Not checked";
}

function ProfileResult({
  result,
}: {
  result: SandboxComparisonResult | undefined;
}) {
  if (!result) return <p className="text-xs text-zinc-400">Not checked</p>;
  if (!result.success) {
    return <p className="text-xs text-red-300">Check failed: {result.error}</p>;
  }
  return (
    <div className="space-y-2">
      <p className="text-xs text-zinc-400">
        Checked{" "}
        <time dateTime={result.checkedAt}>
          {fmtDateTimeMedium(result.checkedAt)}
        </time>
      </p>
      {result.balances && (
        <div className="rounded border border-zinc-800 bg-zinc-950/50 p-3 text-xs">
          <p className="font-medium text-zinc-200">Balances: remote-only</p>
          <p className="mt-1 text-zinc-400">
            {result.balances.balances.length === 0
              ? "PayPal reported no balances."
              : result.balances.balances
                  .map((balance) => `${balance.total} ${balance.currency}`)
                  .join(", ")}
          </p>
          <p className="mt-1 text-zinc-400">
            {result.balances.lastRefreshTime
              ? `PayPal last refreshed these at ${fmtDateTimeMedium(result.balances.lastRefreshTime)}. Balances can lag up to three hours.`
              : "Balances can lag up to three hours behind real time."}
          </p>
        </div>
      )}
    </div>
  );
}

export function SandboxComparison({
  summaries,
}: {
  summaries: SandboxLocalSummary[];
}) {
  const [results, setResults] = useState<
    Record<string, SandboxComparisonResult>
  >({});
  const [syncResults, setSyncResults] = useState<
    Record<string, SandboxSyncOutcome>
  >({});
  const [status, setStatus] = useState("Ready to check PayPal.");
  const [pending, startTransition] = useTransition();

  const runCheck = (profileId: string) => {
    setStatus("Checking one sandbox with PayPal.");
    startTransition(async () => {
      const result = await checkSandboxProfile(profileId);
      setResults((current) => ({ ...current, [profileId]: result }));
      setStatus(
        result.success ? "Sandbox check complete." : "Sandbox check failed.",
      );
    });
  };

  const runCheckAll = () => {
    setResults({});
    setStatus(
      `Checking ${summaries.length} sandboxes with bounded concurrency.`,
    );
    startTransition(async () => {
      const result = await checkAllSandboxProfiles();
      setResults(
        Object.fromEntries(
          result.outcomes.map((item) => [item.profileId, item]),
        ),
      );
      const failures = result.outcomes.filter((item) => !item.success).length;
      setStatus(
        failures === 0
          ? "All sandbox checks completed."
          : `${result.outcomes.length - failures} sandbox checks completed and ${failures} failed.`,
      );
    });
  };

  const runSync = (profileId: string, scope: "all" | SyncDataType) => {
    setStatus(
      `Syncing ${scope === "all" ? "one sandbox" : TYPE_LABELS[scope]}.`,
    );
    startTransition(async () => {
      const result = await syncSandboxProfile(profileId, scope);
      setSyncResults((current) => ({ ...current, [profileId]: result }));
      setStatus(
        result.success ? "Sandbox sync complete." : "Sandbox sync failed.",
      );
    });
  };

  const runSyncAll = () => {
    setStatus(
      `Syncing ${summaries.length} sandboxes with bounded concurrency.`,
    );
    startTransition(async () => {
      const result = await syncAllSandboxProfiles();
      setSyncResults(
        Object.fromEntries(
          result.outcomes.map((item) => [item.profileId, item]),
        ),
      );
      const failures = result.outcomes.filter((item) => !item.success).length;
      setStatus(
        failures === 0
          ? "All sandbox syncs completed."
          : `${result.outcomes.length - failures} sandbox syncs completed and ${failures} failed.`,
      );
    });
  };

  return (
    <>
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" disabled={pending} onClick={runCheckAll}>
          Check all sandboxes
        </Button>
        <Button disabled={pending} onClick={runSyncAll}>
          Sync all sandboxes
        </Button>
      </div>
      <p
        className="text-sm text-zinc-300"
        aria-live="polite"
        aria-busy={pending}
      >
        {status}
      </p>

      <div className="grid gap-5 xl:grid-cols-2">
        {summaries.map((summary) => {
          const result = results[summary.profile.id];
          const syncResult = syncResults[summary.profile.id];
          return (
            <article
              key={summary.profile.id}
              className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-5"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2 className="text-base font-semibold text-zinc-100">
                    {summary.profile.label}
                  </h2>
                  <p className="mt-1 text-xs text-zinc-400">
                    {summary.profile.active
                      ? "Active sandbox"
                      : "Stored sandbox"}{" "}
                    · Client ID {summary.profile.maskedClientId}
                  </p>
                  <p className="mt-1 text-xs text-zinc-400">
                    {summary.profile.accountEmail ?? "No account email"} · App
                    ID {summary.profile.appId ?? "Not reported"}
                  </p>
                  {summary.profile.notes && (
                    <p className="mt-1 text-xs text-zinc-400">
                      {summary.profile.notes}
                    </p>
                  )}
                </div>
                <span className="rounded border border-zinc-700 px-2 py-1 text-xs text-zinc-300">
                  {summary.profile.lastTestedAt
                    ? summary.profile.lastTestOk
                      ? "Credentials verified"
                      : "Credentials refused"
                    : "Credentials not tested"}
                </span>
              </div>

              <p className="mt-4 text-sm text-zinc-300">
                {summary.databaseExists
                  ? "Local database available"
                  : "Never synced"}
              </p>

              <dl className="mt-4 grid grid-cols-2 gap-2 text-xs sm:grid-cols-3">
                {[
                  [
                    "Transactions",
                    summary.counts.transactions,
                    resultState(result, "transactions"),
                  ],
                  ["Plans", summary.counts.plans, resultState(result, "plans")],
                  [
                    "Webhook endpoints",
                    summary.counts.webhookEndpoints,
                    resultState(result, "webhookEndpoints"),
                  ],
                  ["Subscribers", summary.counts.subscribers, "Not comparable"],
                  [
                    "Received deliveries",
                    summary.counts.receivedDeliveries,
                    "Not comparable",
                  ],
                  [
                    "API request history",
                    summary.counts.apiRequests,
                    "Not comparable",
                  ],
                ].map(([label, count, state]) => (
                  <div
                    key={String(label)}
                    className="rounded border border-zinc-800 bg-zinc-950/40 p-2"
                  >
                    <dt className="text-zinc-400">{label}</dt>
                    <dd className="mt-1 text-zinc-100">Local {count}</dd>
                    <dd className="mt-1 font-medium text-zinc-300">{state}</dd>
                  </div>
                ))}
              </dl>

              <div className="mt-4">
                <ProfileResult result={result} />
              </div>
              {syncResult && (
                <p
                  className={`mt-3 text-xs ${syncResult.success ? "text-green-300" : "text-red-300"}`}
                >
                  Sync {syncResult.success ? "completed" : "failed"} at{" "}
                  {fmtDateTimeMedium(syncResult.checkedAt)}
                  {syncResult.error ? `: ${syncResult.error}` : ""}
                </p>
              )}

              <div className="mt-5 flex flex-wrap gap-2">
                <Button
                  disabled={pending}
                  onClick={() => runCheck(summary.profile.id)}
                >
                  Check PayPal
                </Button>
                <Button
                  disabled={pending}
                  onClick={() => runSync(summary.profile.id, "all")}
                >
                  Sync this sandbox
                </Button>
                <Button
                  variant="ghost"
                  disabled={pending || summary.profile.active}
                  onClick={() =>
                    startTransition(async () => {
                      await switchCredentialProfile(summary.profile.id);
                    })
                  }
                >
                  Open sandbox
                </Button>
              </div>
              <div
                className="mt-2 flex flex-wrap gap-2"
                aria-label={`Sync one data type for ${summary.profile.label}`}
              >
                {SYNC_DATA_TYPES.map((type) => (
                  <Button
                    key={type}
                    size="sm"
                    variant="ghost"
                    disabled={pending}
                    onClick={() => runSync(summary.profile.id, type)}
                  >
                    Sync {TYPE_LABELS[type].toLowerCase()}
                  </Button>
                ))}
              </div>
            </article>
          );
        })}
      </div>
    </>
  );
}
