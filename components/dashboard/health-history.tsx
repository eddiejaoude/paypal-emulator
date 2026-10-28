/**
 * The Health page's behavior section (#353): what the integration actually
 * did in a window, beside the window before it, with every count linked to
 * the calls or deliveries behind it.
 *
 * Kept apart from the readiness checks above it on the page on purpose. A
 * check that passes says PayPal Emulator is set up; nothing here can be inferred from
 * one, and nothing here changes one. The arithmetic and every threshold live
 * in lib/health-history.ts; this file only says them out loud.
 */

import Link from "next/link";
import { ButtonLink } from "@/components/ui/button";
import { CARD } from "@/components/ui/card";
import { SectionLabel } from "@/components/ui/section-label";
import { cn } from "@/lib/cn";
import { fmtIsoLondon } from "@/lib/format";
import {
  API_OUTCOME_LABELS,
  API_OUTCOMES,
  apiSuccess,
  compareLatency,
  FORWARD_POLICY_LABELS,
  FORWARD_POLICY_OUTCOMES,
  HANDLER_LABELS,
  HANDLER_OUTCOMES,
  handlerAcceptance,
  HEALTH_BUCKET_MS,
  HEALTH_RETENTION_DAYS,
  HEALTH_WINDOW_LABELS,
  HEALTH_WINDOWS,
  healthFilterHref,
  MIN_HEALTH_SAMPLES,
  trustedDeliveries,
  VERIFICATION_LABELS,
  VERIFICATION_OUTCOMES,
  type HealthFilter,
  type HealthHistory,
  type Percentile,
  type RateComparison,
  type TimeRange,
  type Verdict,
  type WindowCounts,
} from "@/lib/health-history";

/** "1 call" | "12 calls". */
function count(n: number, noun: { one: string; many: string }): string {
  return `${n} ${n === 1 ? noun.one : noun.many}`;
}

const CALLS = { one: "call", many: "calls" };
const DELIVERIES = { one: "delivery", many: "deliveries" };
const ATTEMPTS = { one: "attempt", many: "attempts" };
const ANSWERED = { one: "answered call", many: "answered calls" };

type WindowLabels = { previous: string; previousTitle: string };

const VERDICT_CLASS: Record<Verdict, string> = {
  worse: "border-red-900/50 bg-red-950/40 text-red-400",
  better: "border-green-900/50 bg-green-950/40 text-green-400",
  steady: "border-zinc-700 bg-zinc-800 text-zinc-300",
  insufficient: "border-zinc-700 bg-zinc-800 text-zinc-400",
};

/** What a verdict says, in words: color is never the only signal. */
function VerdictBadge({
  verdict,
  labels,
}: {
  verdict: Verdict;
  labels: WindowLabels;
}) {
  const text = {
    insufficient: `Not enough data to compare: needs ${MIN_HEALTH_SAMPLES} in each window`,
    worse: `Worse than ${labels.previous}`,
    better: `Better than ${labels.previous}`,
    steady: `No meaningful change from ${labels.previous}`,
  }[verdict];
  return (
    <span
      className={cn(
        "inline-flex rounded border px-2 py-0.5 text-xs font-medium",
        VERDICT_CLASS[verdict],
      )}
    >
      {text}
    </span>
  );
}

/** "97% of 120 calls" and the same for the window before. */
function RateLine({
  label,
  rate,
  noun,
  labels,
}: {
  label: string;
  rate: RateComparison;
  noun: { one: string; many: string };
  labels: WindowLabels;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-sm text-zinc-200">
        {label}:{" "}
        {rate.rate === null ? (
          <span className="text-zinc-400">none in this window</span>
        ) : (
          <span className="font-mono font-semibold text-zinc-50">
            {rate.rate}% of {count(rate.total, noun)}
          </span>
        )}
      </p>
      <p className="text-xs text-zinc-400">
        {labels.previousTitle}:{" "}
        {rate.previousRate === null
          ? "none"
          : `${rate.previousRate}% of ${count(rate.previousTotal, noun)}`}
      </p>
      <div>
        <VerdictBadge verdict={rate.verdict} labels={labels} />
      </div>
    </div>
  );
}

/**
 * One row per outcome that happened in either window. A row with calls in the
 * selected window links to them; one with none has nothing to list.
 */
function OutcomeList<T extends string>({
  outcomes,
  labels,
  counts,
  noun,
  filterFor,
}: {
  outcomes: readonly T[];
  labels: Record<T, string>;
  counts: WindowCounts;
  noun: { one: string; many: string };
  filterFor: (outcome: T) => HealthFilter;
}) {
  const rows = outcomes.filter(
    (outcome) =>
      (counts.current[outcome] ?? 0) > 0 || (counts.previous[outcome] ?? 0) > 0,
  );
  if (rows.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1.5 text-sm">
      {rows.map((outcome) => {
        const current = counts.current[outcome] ?? 0;
        const previous = counts.previous[outcome] ?? 0;
        const text = `${labels[outcome]}: ${count(current, noun)}`;
        return (
          <li
            key={outcome}
            className="flex flex-wrap items-baseline justify-between gap-x-3"
          >
            {current > 0 ? (
              <Link
                href={healthFilterHref(filterFor(outcome))}
                className="text-blue-400 underline-offset-2 hover:text-blue-300 hover:underline"
              >
                {text}
              </Link>
            ) : (
              <span className="text-zinc-400">{text}</span>
            )}
            <span className="font-mono text-xs text-zinc-400">
              before: {previous}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** "120 ms" | "1.5 s" | "over 30 s". */
function fmtPercentile(p: Percentile | null): string {
  if (!p) return "none";
  const ms = p.ms < 1000 ? `${p.ms} ms` : `${(p.ms / 1000).toFixed(1)} s`;
  return p.over ? `over ${ms}` : ms;
}

/**
 * One metric's card. A labelled region, so a screen reader can jump between
 * the four and a test can address one by its title.
 */
function MetricCard({
  id,
  title,
  description,
  children,
}: {
  id: string;
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <section aria-labelledby={id} className={cn(CARD, "flex flex-col gap-4")}>
      <div>
        <h3 id={id} className="text-sm font-semibold text-zinc-100">
          {title}
        </h3>
        <p className="mt-0.5 text-xs text-zinc-400">{description}</p>
      </div>
      {children}
    </section>
  );
}

export function HealthHistorySection({ history }: { history: HealthHistory }) {
  const { window: selected, ranges, metrics } = history;
  const labels = HEALTH_WINDOW_LABELS[selected];
  const range: TimeRange = ranges.current;
  const api = apiSuccess(metrics.api);
  const latency = compareLatency(metrics["api-latency"]);
  const handler = handlerAcceptance(metrics.handler);
  const verification = trustedDeliveries(metrics.verification);

  return (
    <section
      aria-labelledby="health-history-heading"
      data-testid="health-history"
      className="flex flex-col gap-4"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <SectionLabel as="h2" id="health-history-heading">
            Integration behavior
          </SectionLabel>
          <p className="mt-1 max-w-3xl text-sm text-zinc-400">
            What your integration actually did through PayPal Emulator, compared
            with {labels.previous}. The checks above say whether the setup is
            ready; a passing credential check is not evidence that calls
            succeed. Counted for this environment only: the emulator and each
            sandbox profile keep separate histories.
          </p>
        </div>
        <nav aria-label="Time window" className="flex flex-shrink-0 gap-2">
          {HEALTH_WINDOWS.map((option) => (
            <ButtonLink
              key={option}
              href={`/dashboard/health?window=${option}`}
              variant={option === selected ? "primary" : "default"}
              size="md"
              aria-current={option === selected ? "page" : undefined}
            >
              {HEALTH_WINDOW_LABELS[option].current}
            </ButtonLink>
          ))}
        </nav>
      </div>

      <p className="text-xs text-zinc-400">
        {fmtIsoLondon(range.from)} to {fmtIsoLondon(range.to)} (Europe/London).
      </p>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <MetricCard
          id="health-api"
          title="PayPal API calls through the proxy"
          description="Every call your app made through the recording proxy, classed the way the recurring-errors inbox classes it."
        >
          <RateLine label="Succeeded" rate={api} noun={CALLS} labels={labels} />
          <OutcomeList
            outcomes={API_OUTCOMES.filter((outcome) => outcome !== "success")}
            labels={API_OUTCOME_LABELS}
            counts={metrics.api}
            noun={CALLS}
            filterFor={(outcome) => ({ metric: "api", outcome, range })}
          />
          <div className="flex flex-col gap-1.5 border-t border-zinc-800 pt-3">
            <p className="text-sm text-zinc-200">
              Target latency:{" "}
              {latency.samples === 0 ? (
                <span className="text-zinc-400">
                  no answered calls in this window
                </span>
              ) : (
                <span className="font-mono text-zinc-50">
                  p50 {fmtPercentile(latency.p50)}, p95{" "}
                  {fmtPercentile(latency.p95)} over{" "}
                  {count(latency.samples, ANSWERED)}
                </span>
              )}
            </p>
            <p className="text-xs text-zinc-400">
              {labels.previousTitle}:{" "}
              {latency.previousSamples === 0
                ? "none"
                : `p50 ${fmtPercentile(latency.previousP50)}, p95 ${fmtPercentile(latency.previousP95)} over ${count(latency.previousSamples, ANSWERED)}`}
            </p>
            <div>
              <VerdictBadge verdict={latency.verdict} labels={labels} />
            </div>
            <p className="text-xs text-zinc-400">
              The round trip to PayPal or the emulator as the proxy timed it,
              without PayPal Emulator&apos;s own recording. Percentiles are
              estimated from a latency histogram.
            </p>
          </div>
          {api.total > 0 && (
            <Link
              href={healthFilterHref({ metric: "api", outcome: "all", range })}
              className="text-xs text-blue-400 underline-offset-2 hover:text-blue-300 hover:underline"
            >
              Show the {count(api.total, CALLS)} in this window
            </Link>
          )}
        </MetricCard>

        <MetricCard
          id="health-handler"
          title="Your webhook handler"
          description="How your handler answered each forward attempt PayPal Emulator made to it. A non-2xx answer here is your app's, not a PayPal API failure."
        >
          <RateLine
            label="Accepted (2xx)"
            rate={handler}
            noun={ATTEMPTS}
            labels={labels}
          />
          <OutcomeList
            outcomes={HANDLER_OUTCOMES}
            labels={HANDLER_LABELS}
            counts={metrics.handler}
            noun={ATTEMPTS}
            filterFor={(outcome) => ({ metric: "handler", outcome, range })}
          />
        </MetricCard>

        <MetricCard
          id="health-verification"
          title="Webhook verification"
          description="Each real delivery's verdict once it settled, counted when the delivery arrived. Deliveries still waiting on PayPal are not counted yet."
        >
          <RateLine
            label="Trusted"
            rate={verification}
            noun={DELIVERIES}
            labels={labels}
          />
          <OutcomeList
            outcomes={VERIFICATION_OUTCOMES}
            labels={VERIFICATION_LABELS}
            counts={metrics.verification}
            noun={DELIVERIES}
            filterFor={(outcome) => ({
              metric: "verification",
              outcome,
              range,
            })}
          />
        </MetricCard>

        <MetricCard
          id="health-forwarding"
          title="Webhook forwarding"
          description="Whether the forward policy let each settled delivery through to your handler. A refused delivery never reached it."
        >
          <OutcomeList
            outcomes={FORWARD_POLICY_OUTCOMES}
            labels={FORWARD_POLICY_LABELS}
            counts={metrics["forward-policy"]}
            noun={DELIVERIES}
            filterFor={(outcome) => ({
              metric: "forward-policy",
              outcome,
              range,
            })}
          />
          {Object.keys(metrics["forward-policy"].current).length === 0 &&
            Object.keys(metrics["forward-policy"].previous).length === 0 && (
              <p className="text-sm text-zinc-400">
                No settled deliveries in either window.
              </p>
            )}
        </MetricCard>
      </div>

      <p className="text-xs text-zinc-400">
        Counts are kept in {HEALTH_BUCKET_MS / 60_000}-minute buckets for{" "}
        {HEALTH_RETENTION_DAYS} days, then deleted. Seeded sample data, PayPal
        Emulator&apos;s own connection test and calls PayPal Emulator sends
        itself (the API Explorer, a replay, a workflow run, a Test Lab scenario
        or the example store) are never counted. A count links to the calls or
        deliveries PayPal Emulator still holds. The request log keeps only the
        newest calls, and only the newest failed or unverified tunnel deliveries
        are kept, so an older count can list fewer than it counted.
      </p>
    </section>
  );
}
