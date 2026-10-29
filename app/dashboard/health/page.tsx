import { Suspense } from "react";
import { getHealthChecks } from "@/lib/paypal";
import { summarizeHealthChecks } from "@/lib/health-summary";
import {
  DEFAULT_HEALTH_WINDOW,
  isHealthWindow,
  type HealthHistory,
  type HealthWindow,
} from "@/lib/health-history";
import { getHealthHistory } from "@/lib/health-history-store";
import { HealthHistorySection } from "@/components/dashboard/health-history";
import type { HealthCheck, HealthStatus } from "@/types";
import { IconExternal, IconWarn } from "@/components/ui/icons";

import type { Metadata } from "next";
import { navLabel } from "@/components/layout/nav-items";
import { SectionLabel } from "@/components/ui/section-label";
import { cn } from "@/lib/cn";

export const metadata: Metadata = { title: navLabel("health") };

// ─── Icons (local — not shared) ──────────────────────────────────────────────

function IconPass() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <circle cx="8" cy="8" r="7" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M5 8l2 2 4-4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconFail() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <circle cx="8" cy="8" r="7" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M5.5 5.5l5 5M10.5 5.5l-5 5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

// ─── Status config ────────────────────────────────────────────────────────────

const STATUS_CONFIG: Record<
  HealthStatus,
  {
    icon: React.ReactNode;
    border: string;
    bg: string;
    iconColor: string;
    label: string;
    labelColor: string;
  }
> = {
  pass: {
    icon: <IconPass />,
    border: "border-green-900/40",
    bg: "bg-green-950/10",
    iconColor: "text-green-400",
    label: "Pass",
    labelColor: "text-green-400",
  },
  warn: {
    icon: <IconWarn />,
    border: "border-amber-900/40",
    bg: "bg-amber-950/10",
    iconColor: "text-amber-400",
    label: "Warning",
    labelColor: "text-amber-400",
  },
  fail: {
    icon: <IconFail />,
    border: "border-red-900/40",
    bg: "bg-red-950/10",
    iconColor: "text-red-400",
    label: "Fail",
    labelColor: "text-red-400",
  },
};

// ─── Check card ───────────────────────────────────────────────────────────────

function CheckCard({ check }: { check: HealthCheck }) {
  const config = STATUS_CONFIG[check.status];

  return (
    <div className={`rounded-lg border p-5 ${config.border} ${config.bg}`}>
      <div className="flex items-start justify-between gap-4">
        <div className="flex items-start gap-3">
          <span className={`mt-0.5 flex-shrink-0 ${config.iconColor}`}>
            {config.icon}
          </span>
          <div>
            <p className="text-sm font-medium text-zinc-200">{check.label}</p>
            <p className="mt-0.5 text-xs text-zinc-400">{check.description}</p>
          </div>
        </div>
        <span
          className={`flex-shrink-0 rounded border px-2 py-0.5 font-mono text-xs font-semibold ${
            check.status === "pass"
              ? "border-green-900/50 bg-green-950/40 text-green-400"
              : check.status === "warn"
                ? "border-amber-900/50 bg-amber-950/40 text-amber-400"
                : "border-red-900/50 bg-red-950/40 text-red-400"
          }`}
        >
          {config.label}
        </span>
      </div>

      {check.detail && (
        <p className="mt-3 rounded border border-zinc-800 bg-zinc-950/50 px-3 py-2 font-mono text-xs text-zinc-400">
          {check.detail}
        </p>
      )}

      {check.fixUrl && check.fixLabel && (
        <div className="mt-3">
          <a
            href={check.fixUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs text-zinc-300 transition-colors hover:bg-zinc-700 hover:text-zinc-50"
          >
            {check.fixLabel}
            <IconExternal />
          </a>
        </div>
      )}
    </div>
  );
}

// ─── Report ───────────────────────────────────────────────────────────────────

interface HealthReport {
  checks: HealthCheck[];
  history: HealthHistory;
}

async function loadHealthReport(window: HealthWindow): Promise<HealthReport> {
  const [checks, history] = await Promise.all([
    getHealthChecks(),
    getHealthHistory(window),
  ]);
  return { checks, history };
}

/**
 * The summary the pill and the counts read. `unknown` is unreachable from
 * here and still has to be written: the type covers the rail, which can
 * have no verdict at all, while this page always has one. getHealthChecks()
 * pushes the environment check unconditionally in both modes (lib/paypal.ts),
 * so `checks` is never empty on the server.
 */
function summarize(checks: HealthCheck[]) {
  const summary = summarizeHealthChecks(checks);
  return {
    ...summary,
    overallConfig:
      summary.overallStatus === "unknown"
        ? undefined
        : STATUS_CONFIG[summary.overallStatus],
  };
}

// ─── Loading states ───────────────────────────────────────────────────────────

/**
 * Where the overall status pill will be. Decorative: the checks' fallback
 * below is the one status region, so the wait is announced once.
 * 38px is the pill's own height: `py-2` around the 20px `text-sm` line,
 * plus its border.
 */
function OverallStatusPillLoading() {
  return (
    <div
      aria-hidden
      className="h-[38px] w-48 flex-shrink-0 self-start skeleton rounded-full border border-zinc-800 bg-zinc-900"
    />
  );
}

/**
 * The checks' fallback: the summary bar's three counts and the two columns
 * of cards. A status region whose only text names what is loading (#855),
 * with no `aria-busy`, for the reason app/dashboard/accounts/loading.tsx
 * gives. `dashboard-loading` is the id every dashboard loader shares, so
 * e2e/support/navigation.ts waits it out after a soft navigation (#930).
 */
function HealthChecksLoading() {
  return (
    <div
      data-testid="dashboard-loading"
      role="status"
      className="flex flex-col gap-6"
    >
      <span className="sr-only">Loading health checks</span>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        {[0, 1, 2].map((i) => (
          <div
            key={i}
            className="h-[90px] skeleton rounded-lg border border-zinc-800 bg-zinc-900"
          />
        ))}
      </div>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {[0, 1].map((column) => (
          <div key={column}>
            <div className="mb-3 flex h-4 items-center">
              <div className="h-3 w-28 skeleton rounded bg-zinc-800" />
            </div>
            <div className="space-y-3">
              {[0, 1, 2].map((i) => (
                <div
                  key={i}
                  className="h-28 skeleton rounded-lg border border-zinc-800 bg-zinc-900"
                />
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ─── Report sections ──────────────────────────────────────────────────────────

async function OverallStatusPill({
  report,
}: {
  report: Promise<HealthReport>;
}) {
  const { overallStatus, overallConfig } = summarize((await report).checks);
  return (
    <div
      className={`flex flex-shrink-0 items-center gap-2 self-start rounded-full border px-4 py-2 ${
        overallStatus === "unknown"
          ? "border-zinc-700 bg-zinc-900"
          : overallStatus === "pass"
            ? "border-green-800 bg-green-950"
            : overallStatus === "warn"
              ? "border-amber-800 bg-amber-950"
              : "border-red-800 bg-red-950"
      }`}
    >
      <span className={overallConfig?.iconColor ?? "text-zinc-400"}>
        {overallConfig?.icon ?? <IconWarn />}
      </span>
      <span
        className={`text-sm font-medium ${overallConfig?.iconColor ?? "text-zinc-400"}`}
      >
        {overallStatus === "unknown"
          ? "Health unavailable"
          : overallStatus === "pass"
            ? "All systems healthy"
            : overallStatus === "warn"
              ? "Warnings detected"
              : "Action required"}
      </span>
    </div>
  );
}

async function HealthReportBody({ report }: { report: Promise<HealthReport> }) {
  const { checks, history } = await report;
  const { pass, warn, fail } = summarize(checks);

  return (
    <>
      {/* Summary bar */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <div className="rounded-lg border border-green-900/30 bg-green-950/10 px-5 py-4">
          <p className="text-xs text-zinc-400">Passing</p>
          <p className="mt-2 font-mono text-2xl font-semibold text-green-400">
            {pass}
          </p>
        </div>
        <div className="rounded-lg border border-amber-900/30 bg-amber-950/10 px-5 py-4">
          <p className="text-xs text-zinc-400">Warnings</p>
          <p className="mt-2 font-mono text-2xl font-semibold text-amber-400">
            {warn}
          </p>
        </div>
        <div className="rounded-lg border border-red-900/30 bg-red-950/10 px-5 py-4">
          <p className="text-xs text-zinc-400">Failing</p>
          <p
            className={`mt-2 font-mono text-2xl font-semibold ${fail > 0 ? "text-red-400" : "text-zinc-400"}`}
          >
            {fail}
          </p>
        </div>
      </div>

      {/* Checks — two columns from lg: what needs attention on the left
          (failures before warnings), healthy checks on the right, so problems
          and confirmation are visible side by side instead of one long list. */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section>
          <SectionLabel
            className={cn(
              "mb-3",
              fail > 0 ? "text-red-400" : warn > 0 ? "text-amber-400" : "",
            )}
          >
            Needs attention ({fail + warn})
          </SectionLabel>
          {fail + warn === 0 ? (
            <div className="rounded-lg border border-green-900/40 bg-green-950/10 p-5">
              <p className="text-sm text-green-400">
                Nothing needs attention: every check passes.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {[...checks]
                .filter((c) => c.status !== "pass")
                .sort((a, b) => {
                  const order = { fail: 0, warn: 1, pass: 2 };
                  return order[a.status] - order[b.status];
                })
                .map((check) => (
                  <CheckCard key={check.id} check={check} />
                ))}
            </div>
          )}
        </section>

        <section>
          <SectionLabel className="mb-3">Passing ({pass})</SectionLabel>
          {pass === 0 ? (
            <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-5">
              <p className="text-sm text-zinc-400">
                No checks passing yet. Work through the list on the left.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {checks
                .filter((c) => c.status === "pass")
                .map((check) => (
                  <CheckCard key={check.id} check={check} />
                ))}
            </div>
          )}
        </section>
      </div>

      {/* Footer note */}
      <p className="text-xs text-zinc-400">
        Checks run against your current environment: the offline emulator or
        your PayPal sandbox. Re-run by refreshing the page.
      </p>

      <HealthHistorySection history={history} />
    </>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

/**
 * The header renders at once and the checks stream in behind it (#1200).
 * This is the slowest dashboard page on `npm run dev` (596ms, #99): the
 * checks make a real token request to the emulator, and with no
 * dashboard-wide `loading.tsx` any longer, a page that awaited them before
 * its `<h1>` would hold the click with nothing new on screen. So the report
 * is started here and awaited by the two sections that need it, each
 * behind its own boundary, one promise between them.
 */
export default async function HealthPage({
  searchParams,
}: {
  searchParams: Promise<{ window?: string | string[] }>;
}) {
  // The behavior section's window, from the URL so a comparison can be
  // linked to. Anything that is not one of the windows falls back to the
  // default rather than being trusted (#353).
  const { window: windowParam } = await searchParams;
  const historyWindow = isHealthWindow(windowParam)
    ? windowParam
    : DEFAULT_HEALTH_WINDOW;
  const report = loadHealthReport(historyWindow);

  return (
    <div className="flex flex-col gap-6 p-4 sm:p-6 lg:p-8">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold text-zinc-50">Health Check</h1>
          <p className="mt-1 text-sm text-zinc-400">
            Readiness checks for your PayPal setup, and below them what your
            integration actually did over time.
          </p>
        </div>

        {/* Overall status pill */}
        <Suspense fallback={<OverallStatusPillLoading />}>
          <OverallStatusPill report={report} />
        </Suspense>
      </div>

      <Suspense fallback={<HealthChecksLoading />}>
        <HealthReportBody report={report} />
      </Suspense>
    </div>
  );
}
