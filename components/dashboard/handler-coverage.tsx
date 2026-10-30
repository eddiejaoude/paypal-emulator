import Link from "next/link";
import type {
  CoverageReport,
  CoverageRow,
  CoverageStatus,
} from "@/lib/coverage";
import { coverageChipLabel } from "@/lib/coverage";
import { fmtDateTimeMedium } from "@/lib/format";
import { CoverageDisclosure } from "@/components/dashboard/coverage-disclosure";
import { SectionLabel } from "@/components/ui/section-label";
import { chipStyles, hueStyles } from "@/components/ui/badge";
import {
  FORWARD_TARGET_HREF,
  SET_FORWARD_TARGET_ACTION,
} from "@/lib/mode-copy";

/**
 * Handler coverage panel — which event types the developer's webhook handler
 * has proven it can process (returned 2xx for), which it rejects, and which
 * it has never even seen. Server component: pure presentation of a
 * CoverageReport.
 */

/**
 * The verdict colours, from the shared hue table (#188).
 *
 * `never` is the one that does not take the chip surface: it has always been
 * OPAQUE zinc-800 where the other four are translucent, and over this panel's
 * zinc-900 that is a visibly lighter grey. `hueStyles.inert.badge` is that
 * exact class set — so it reads from the table too, just from the other
 * surface, rather than being flattened onto `chipStyles.inert` and quietly
 * darkening.
 */
const STATUS_CHIP: Record<CoverageRow["status"], string> = {
  covered: chipStyles["settled"],
  failing: chipStyles["failed"],
  unforwarded: chipStyles["waiting"],
  blocked: chipStyles["blocked"],
  never: hueStyles["inert"].badge,
};

const STATUS_LABEL: Record<CoverageRow["status"], string> = {
  covered: "Covered",
  failing: "Failing",
  unforwarded: "Not forwarded",
  blocked: "Blocked",
  never: "Never seen",
};

/** Legend order: best verdict first, so the key reads as a scale. */
const STATUS_ORDER: readonly CoverageStatus[] = [
  "covered",
  "failing",
  "unforwarded",
  "blocked",
  "never",
];

/** The simulator, preseeded with this event type. */
function simulateHref(type: string): string {
  return `/dashboard/sandbox?simulate=${encodeURIComponent(type)}`;
}

function StatusDetail({ row }: { row: CoverageRow }) {
  switch (row.status) {
    case "covered":
      // The "last" clause only when there is a time to show: a bare dash in
      // its place reads as nothing at all to assistive tech (#578).
      return (
        <span className="text-xs text-zinc-400">
          Accepted {row.accepted}×
          {row.lastAcceptedAt &&
            ` · last ${fmtDateTimeMedium(row.lastAcceptedAt)}`}
        </span>
      );
    case "failing":
      return (
        <span className="text-xs text-red-400">
          Delivered {row.attempted}×: your handler never returned 2xx
        </span>
      );
    case "unforwarded":
      return (
        <span className="text-xs text-amber-400/90">
          Seen {row.seen}× but never delivered: nothing of this type was ever
          offered to your handler
        </span>
      );
    case "blocked":
      return (
        <span className="text-xs text-orange-400/90">
          {row.blocked}× refused by PayPal Emulator: signature verification
          failed, so your handler never saw them
        </span>
      );
    case "never":
      return row.simulatable ? (
        <Link
          href={simulateHref(row.type)}
          className="text-xs text-blue-400 underline underline-offset-2 hover:text-blue-300"
        >
          Simulate one from the Test Lab <span aria-hidden="true">→</span>
        </Link>
      ) : (
        <span className="text-xs text-zinc-400">{row.hint}</span>
      );
  }
}

/**
 * One chip of the collapsed strip: an event type, coloured by verdict. A
 * simulatable type carries the same simulator deep link its card does, so the
 * strip is a control and not just a summary; a type PayPal alone can fire
 * carries the hint that explains why it has no link.
 */
function CoverageChip({ row }: { row: CoverageRow }) {
  const verdict = `${row.type}: ${STATUS_LABEL[row.status]}`;
  const shape = `block rounded border px-1.5 py-0.5 font-mono text-[10px] leading-4 ${STATUS_CHIP[row.status]}`;

  return row.simulatable ? (
    <Link
      href={simulateHref(row.type)}
      data-testid="coverage-chip"
      data-type={row.type}
      data-status={row.status}
      aria-label={`${verdict}. Simulate one from the Test Lab`}
      title={`${verdict}. ${row.description}. Simulate one from the Test Lab.`}
      className={`${shape} transition-colors hover:border-zinc-500 hover:text-zinc-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-500`}
    >
      {coverageChipLabel(row.type)}
    </Link>
  ) : (
    <span
      data-testid="coverage-chip"
      data-type={row.type}
      data-status={row.status}
      title={`${verdict}. ${row.description}. ${row.hint}`}
      className={shape}
    >
      {coverageChipLabel(row.type)}
    </span>
  );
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

  // Rendered full width under the Webhooks page's stat cards as a strip: a
  // chip per tracked type, collapsed, with the per-type cards behind a
  // disclosure. As a 380px right rail it was 2456px of cards that squeezed
  // the event feed — the page's primary content — into two thirds of the
  // width (#103).
  return (
    <section>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <SectionLabel>Handler Coverage</SectionLabel>
        {/* Without a forward target every verdict would be a gap PayPal Emulator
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
          // One phrase for "nothing to measure", shared with the Overview
          // Handler Acceptance card (#578).
          <span className="text-xs text-zinc-400">Not measured</span>
        )}
      </div>

      {!hasForwardTarget ? (
        <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-4">
          <p className="text-xs text-zinc-400">
            Coverage needs somewhere to deliver. Set your handler&apos;s URL as
            the forward target in Settings, then capture an order from the Test
            Lab.
          </p>
          {/* Lands on the field itself: Settings mounts one tab's sections at
              a time, so the bare url would land on a page without it. */}
          <Link
            href={FORWARD_TARGET_HREF}
            className="mt-2 inline-block text-xs text-blue-400 underline underline-offset-2 hover:text-blue-300"
          >
            {SET_FORWARD_TARGET_ACTION} <span aria-hidden="true">→</span>
          </Link>
        </div>
      ) : (
        <div className="rounded-lg border border-zinc-800 bg-zinc-900">
          <div className="border-b border-zinc-800 px-4 py-3">
            <p className="text-xs text-zinc-400">
              Measured against real deliveries to your forward target: an event
              type counts as covered once your handler has returned 2xx for it.
              Seeded sample events and Test Lab fault tests don&apos;t count.
            </p>
          </div>
          <ul
            data-testid="coverage-chips"
            className="flex flex-wrap gap-1.5 px-4 py-3"
          >
            {rows.map((row) => (
              <li key={row.type} className="flex">
                <CoverageChip row={row} />
              </li>
            ))}
          </ul>
          {/* The chips are colour only, so the key has to be on screen with
              them — the verdicts actually present, not all five. */}
          <ul className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 pb-3 text-[10px] uppercase tracking-wide text-zinc-400">
            {STATUS_ORDER.filter((status) =>
              rows.some((r) => r.status === status),
            ).map((status) => (
              <li key={status} className="flex items-center gap-1.5">
                <span
                  aria-hidden
                  className={`h-2 w-2 rounded-sm border ${STATUS_CHIP[status]}`}
                />
                {STATUS_LABEL[status]}
              </li>
            ))}
          </ul>
          <CoverageDisclosure>
            <ul className="divide-y divide-zinc-800 border-t border-zinc-800">
              {rows.map((row) => (
                <li
                  key={row.type}
                  data-testid="coverage-row"
                  className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-start sm:gap-4"
                >
                  <div className="flex items-center gap-2 sm:w-[26rem] sm:shrink-0">
                    <span className="min-w-0 truncate font-mono text-xs font-medium text-zinc-300">
                      {row.type}
                    </span>
                    <span
                      className={`flex-shrink-0 rounded border px-2 py-0.5 text-[11px] font-medium ${STATUS_CHIP[row.status]}`}
                    >
                      {STATUS_LABEL[row.status]}
                    </span>
                  </div>
                  <div className="min-w-0">
                    <p className="text-xs text-zinc-400">
                      {row.description}
                      {row.critical && (
                        // Red only while it's a GAP: the badge marks
                        // importance, the chip marks state — a covered
                        // critical type is fine and must not read as an alarm.
                        <span
                          className={`ml-1.5 rounded border px-1.5 py-0.5 text-[10px] ${
                            row.status === "covered"
                              ? "border-zinc-700 bg-zinc-800 text-zinc-400"
                              : "border-red-900/60 bg-red-950/40 text-red-400"
                          }`}
                          title={
                            row.status === "covered"
                              ? "Critical for money handling, and covered"
                              : "Missing this event breaks money handling"
                          }
                        >
                          critical
                        </span>
                      )}
                    </p>
                    <div className="mt-0.5">
                      <StatusDetail row={row} />
                    </div>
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
          </CoverageDisclosure>
        </div>
      )}
    </section>
  );
}
