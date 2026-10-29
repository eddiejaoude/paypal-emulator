"use client";

import { useEffect, useRef, useState, useTransition } from "react";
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
import { settledFocusIsFree } from "@/components/ui/use-server-action";
import { COMPARISON_LABELS } from "@/lib/sandbox-comparison";
import { fmtDateTimeMedium } from "@/lib/format";
import {
  SYNC_DATA_TYPES,
  SYNC_DATA_TYPE_LABEL,
  type SyncDataType,
} from "@/lib/sync-data-types";
import type { SandboxLocalSummary } from "@/lib/sandbox-overview";

function resultState(
  result: SandboxComparisonResult | undefined,
  key: "transactions" | "plans" | "webhookEndpoints",
): string {
  if (!result) return "Not checked";
  if (result.failures?.some((failure) => failure.resource === key)) {
    return "Check failed";
  }
  const comparison = result[key];
  return comparison ? COMPARISON_LABELS[comparison.state] : "Not checked";
}

function ProfileResult({
  result,
}: {
  result: SandboxComparisonResult | undefined;
}) {
  if (!result) return <p className="text-xs text-zinc-400">Not checked</p>;
  if (!result.success && !result.failures) {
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
      {result.failures?.map((failure) => (
        <p key={failure.resource} className="text-xs text-red-300">
          {failure.resource}: Check failed. {failure.error}
        </p>
      ))}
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

  /**
   * Every action button here is `disabled={pending}`, and the browser takes
   * focus off a control the moment it is disabled, so a keyboard user who
   * pressed Check PayPal found focus on `body` once the check settled, 44
   * Tab stops from where they were (#921). The press remembers its button;
   * the settle hands focus back to it once `pending` clears (`.focus()` on
   * a still-disabled button does nothing), and only when the disable is
   * what dropped it: the rule every action row shares, `settledFocusIsFree`
   * in use-server-action.ts. The status line above is the polite region
   * that announces the result, so focus stays on the control and the
   * reader still hears the outcome.
   *
   * Open sandbox is the one button still disabled once it has worked: its
   * card is now the active sandbox, so there is nothing to hand focus back
   * to. The card takes it instead (`tabIndex={-1}` on the `article`), so the
   * reader stays on the sandbox they opened and the next Tab is its Check
   * PayPal. A refused switch leaves the button enabled, and focus goes back
   * to it like every other press.
   */
  const pressed = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (pending || !pressed.current) return;
    const button = pressed.current;
    pressed.current = null;
    if (!settledFocusIsFree(button)) return;
    (button.disabled ? button.closest("article") : button)?.focus();
  }, [pending]);
  const press = (event: React.MouseEvent<HTMLButtonElement>) => {
    pressed.current = event.currentTarget;
  };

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
    setStatus(`Checking ${summaries.length} sandboxes with PayPal.`);
    startTransition(async () => {
      const result = await checkAllSandboxProfiles();
      setResults(
        Object.fromEntries(
          result.outcomes.map((item) => [item.profileId, item]),
        ),
      );
      const failures = result.outcomes.filter((item) => !item.success).length;
      const succeeded = result.outcomes.length - failures;
      setStatus(
        failures === 0
          ? "All sandbox checks completed."
          : `${succeeded} sandbox check${succeeded === 1 ? "" : "s"} completed and ${failures} failed.`,
      );
    });
  };

  const runSync = (profileId: string, scope: "all" | SyncDataType) => {
    setStatus(
      `Syncing ${scope === "all" ? "one sandbox" : SYNC_DATA_TYPE_LABEL[scope]}.`,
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
    setStatus(`Syncing ${summaries.length} sandboxes.`);
    startTransition(async () => {
      const result = await syncAllSandboxProfiles();
      setSyncResults(
        Object.fromEntries(
          result.outcomes.map((item) => [item.profileId, item]),
        ),
      );
      const failures = result.outcomes.filter((item) => !item.success).length;
      const succeeded = result.outcomes.length - failures;
      setStatus(
        failures === 0
          ? "All sandbox syncs completed."
          : `${succeeded} sandbox sync${succeeded === 1 ? "" : "s"} completed and ${failures} failed.`,
      );
    });
  };

  return (
    <>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          disabled={pending}
          onClick={(event) => {
            press(event);
            runCheckAll();
          }}
        >
          Check all sandboxes
        </Button>
        <Button
          disabled={pending}
          onClick={(event) => {
            press(event);
            runSyncAll();
          }}
        >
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
              tabIndex={-1}
              aria-labelledby={`sandbox-card-${summary.profile.id}`}
              className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2
                    id={`sandbox-card-${summary.profile.id}`}
                    className="text-base font-semibold text-zinc-100"
                  >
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
                {summary.hasSynced
                  ? "Local snapshot available"
                  : "Never synced"}
              </p>
              {summary.hasSynced && (
                <p className="mt-1 text-xs text-zinc-400">
                  {summary.syncMeta
                    .filter((meta) => meta.lastSynced !== null)
                    .map(
                      (meta) =>
                        `${SYNC_DATA_TYPE_LABEL[meta.dataType]}: ${fmtDateTimeMedium(meta.lastSynced ?? "")}`,
                    )
                    .join(" · ")}
                </p>
              )}
              {summary.lastFailedSync && (
                <p className="mt-1 text-xs text-red-300">
                  Last failed sync at{" "}
                  {fmtDateTimeMedium(summary.lastFailedSync.at)}:{" "}
                  {summary.lastFailedSync.error}
                </p>
              )}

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
                <div className="mt-3 text-xs">
                  <p
                    className={
                      syncResult.success && !syncResult.failures
                        ? "text-green-300"
                        : "text-red-300"
                    }
                  >
                    Sync{" "}
                    {syncResult.failures
                      ? "partly completed"
                      : syncResult.success
                        ? "completed"
                        : "failed"}{" "}
                    at {fmtDateTimeMedium(syncResult.checkedAt)}
                    {syncResult.error ? `: ${syncResult.error}` : ""}
                  </p>
                  {syncResult.failures?.map((failure) => (
                    <p key={failure.type} className="mt-1 text-red-300">
                      {SYNC_DATA_TYPE_LABEL[failure.type]} failed:{" "}
                      {failure.error}
                    </p>
                  ))}
                </div>
              )}

              <div className="mt-5 flex flex-wrap gap-2">
                <Button
                  disabled={pending}
                  onClick={(event) => {
                    press(event);
                    runCheck(summary.profile.id);
                  }}
                >
                  Check PayPal
                </Button>
                <Button
                  disabled={pending}
                  onClick={(event) => {
                    press(event);
                    runSync(summary.profile.id, "all");
                  }}
                >
                  Sync this sandbox
                </Button>
                <Button
                  variant="ghost"
                  disabled={pending || summary.profile.active}
                  onClick={(event) => {
                    press(event);
                    startTransition(async () => {
                      await switchCredentialProfile(summary.profile.id);
                    });
                  }}
                >
                  Open sandbox
                </Button>
              </div>
              <div
                role="group"
                className="mt-2 flex flex-wrap gap-2"
                aria-label={`Sync one data type for ${summary.profile.label}`}
              >
                {SYNC_DATA_TYPES.map((type) => (
                  <Button
                    key={type}
                    size="sm"
                    variant="ghost"
                    disabled={pending}
                    onClick={(event) => {
                      press(event);
                      runSync(summary.profile.id, type);
                    }}
                  >
                    Sync {SYNC_DATA_TYPE_LABEL[type]}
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
