"use client";

import { Fragment, useState } from "react";
import Link from "next/link";
import {
  ActivityIcon,
  ACTIVITY_STATUS_NAME,
} from "@/components/layout/activity-icon";
import { Button } from "@/components/ui/button";
import { EmptyRow } from "@/components/ui/empty-state";
import { IconChevron } from "@/components/ui/icons";
import { RovingRow, RovingRowsProvider } from "@/components/ui/roving-rows";
import { SectionLabel } from "@/components/ui/section-label";
import { fmtCurrency, fmtDateTimeFull, fmtTimeWithSeconds } from "@/lib/format";
import type {
  ActivityGroup,
  ActivityGroupChild,
  ActivityGroupSubject,
  ActivityKind,
} from "@/types";

/** What each item type is called in the table's own words. */
const KIND_LABEL: Record<ActivityKind, string> = {
  payment: "Payment",
  webhook: "Webhook",
  subscriber: "Subscriber",
};

/** The same words, counted: "1 payment, 2 webhooks". */
const KIND_NOUN: Record<ActivityKind, [one: string, many: string]> = {
  payment: ["payment", "payments"],
  webhook: ["webhook", "webhooks"],
  subscriber: ["subscriber", "subscribers"],
};

const SUBJECT_LABEL: Record<ActivityGroupSubject["kind"], string> = {
  payment: "Payment",
  subscription: "Subscription",
  webhook: "Webhook",
};

const COLUMNS = 5;

/**
 * The group in words a screen reader can tell apart from every other group:
 * two reporting rows can share a transaction_id and two deliveries can name
 * one resource, so the row key or the delivery id goes in too, the way the
 * Payments expander names its row.
 */
function describe(subject: ActivityGroupSubject): string {
  switch (subject.kind) {
    case "payment":
      return subject.rowKey === subject.id
        ? `payment ${subject.id}`
        : `payment ${subject.id}, PayPal Emulator row ${subject.rowKey}`;
    case "subscription":
      return `subscription ${subject.id}`;
    case "webhook":
      return `webhook ${subject.id}, delivery ${subject.deliveryId}`;
  }
}

/**
 * "3 items: 1 payment, 2 webhooks", in a fixed kind order. A group of one is
 * just "1 payment": the breakdown already is the count.
 */
function summarize(children: readonly ActivityGroupChild[]): string {
  const counts = children.reduce<Record<ActivityKind, number>>(
    (acc, child) => ({ ...acc, [child.kind]: acc[child.kind] + 1 }),
    { payment: 0, subscriber: 0, webhook: 0 },
  );
  const parts = (["payment", "subscriber", "webhook"] as const)
    .filter((kind) => counts[kind] > 0)
    .map((kind) => {
      const [one, many] = KIND_NOUN[kind];
      return `${counts[kind]} ${counts[kind] === 1 ? one : many}`;
    });
  const total = children.length;
  return total === 1 ? parts.join(", ") : `${total} items: ${parts.join(", ")}`;
}

/** The source-specific facts of one child, never a payload. */
function factsOf(child: ActivityGroupChild): string[] {
  const status = ACTIVITY_STATUS_NAME[child.status];
  switch (child.kind) {
    case "payment":
      return [
        status,
        fmtCurrency(child.amount.amount, child.amount.currency),
        ...(child.rowKey === child.resourceId
          ? []
          : [`PayPal Emulator row ${child.rowKey}`]),
      ];
    case "webhook":
      return [
        status,
        child.eventType,
        ...(child.resourceId ? [`resource ${child.resourceId}`] : []),
      ];
    case "subscriber":
      return [status, child.plan, `subscription ${child.resourceId}`];
  }
}

function GroupTimeline({
  group,
  windowLimit,
}: {
  group: ActivityGroup;
  windowLimit: number;
}) {
  const { subject, children } = group;
  return (
    <div className="px-5 pb-5 pt-3">
      <div className="rounded-lg border border-zinc-800 bg-zinc-950 p-4">
        <SectionLabel as="p" className="mb-4">
          Activity timeline
        </SectionLabel>
        {group.truncated && (
          <p className="mb-4 text-xs text-amber-300">
            Activity reads the newest {windowLimit} items, so earlier activity
            for this {SUBJECT_LABEL[subject.kind].toLowerCase()} may not be
            shown here. Payments, Webhooks and Subscriptions hold the full
            history.
          </p>
        )}
        <ol aria-label={`Activity for ${describe(subject)}, oldest first`}>
          {children.map((child, i) => (
            <li
              key={child.id}
              className="flex items-start gap-3"
              title={child.title}
            >
              {/* Icon + connector: the Payments timeline's dot and line,
                  with the feed's own glyph so kind and outcome read the
                  same here as in the rail. */}
              <div className="flex flex-col items-center">
                <ActivityIcon kind={child.kind} status={child.status} />
                {i < children.length - 1 && (
                  <div
                    className="mt-1 w-px flex-1 bg-zinc-800"
                    style={{ minHeight: "28px" }}
                  />
                )}
              </div>
              <div className="min-w-0 flex-1 pb-4">
                <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                  <p className="text-xs text-zinc-300">
                    {KIND_LABEL[child.kind]}{" "}
                    <Link
                      href={child.href}
                      className="font-mono font-medium text-zinc-200 transition-colors hover:text-blue-400"
                    >
                      {child.label}
                    </Link>
                  </p>
                  <time
                    dateTime={child.timestamp}
                    className="flex-shrink-0 font-mono text-xs text-zinc-400"
                  >
                    {fmtDateTimeFull(child.timestamp)}
                  </time>
                </div>
                <p className="mt-0.5 break-all font-mono text-xs text-zinc-400">
                  {factsOf(child).join(" · ")}
                </p>
                {child.title && (
                  <p className="mt-0.5 text-xs text-zinc-400">{child.title}</p>
                )}
              </div>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}

/**
 * The Activity table, one row per correlated group (#984).
 *
 * The interaction is the Payments table's (components/dashboard/
 * payments-client.tsx): a chevron button carrying `aria-expanded`, the whole
 * row as the larger target for pointer, Enter and Space, one group open at a
 * time, and the expanded detail sized to the scroll port so it reads without
 * horizontal scrolling. A client component for the same reason that one is:
 * the open group is state, and a server component cannot hand a row an
 * `onOpen`.
 */
export function ActivityGroupsTable({
  groups,
  emptyHint,
  windowLimit,
}: {
  /** This page's groups, newest first. */
  groups: ActivityGroup[];
  emptyHint: string;
  /** The bounded read the groups come from (ACTIVITY_FEED_MAX). */
  windowLimit: number;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);

  function toggle(id: string) {
    setExpandedId((prev) => (prev === id ? null : id));
  }

  return (
    // @container: the expanded timeline sizes itself to this scroll port
    // (100cqw) instead of the wide table, as on Payments.
    <div className="@container overflow-x-auto">
      <table className="w-full min-w-[44rem] text-sm">
        <thead>
          <tr className="border-b border-zinc-800">
            {/* Named for a screen reader only: the chevron in each row says
                what it does, and an unnamed column is announced as nothing
                (axe empty-table-header, #514). */}
            <th className="w-8 px-3 py-3.5">
              <span className="sr-only">Details</span>
            </th>
            <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
              Resource
            </th>
            <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
              Activity
            </th>
            <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
              Latest outcome
            </th>
            <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
              Latest
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-zinc-800">
          {groups.length === 0 && (
            <EmptyRow
              colSpan={COLUMNS}
              message="No activity yet."
              hint={emptyHint}
            />
          )}
          <RovingRowsProvider count={groups.length}>
            {groups.map((group, i) => {
              const isOpen = expandedId === group.id;
              const { subject, latest } = group;
              const described = describe(subject);
              return (
                <Fragment key={group.id}>
                  <RovingRow
                    index={i}
                    onOpen={() => toggle(group.id)}
                    label={`Activity for ${described}`}
                    className={`transition-colors ${
                      isOpen ? "bg-zinc-800/60" : "hover:bg-zinc-800/40"
                    }`}
                  >
                    <td className="px-3 py-4">
                      <Button
                        variant="ghost"
                        size="none"
                        onClick={(e) => {
                          e.stopPropagation();
                          toggle(group.id);
                        }}
                        aria-expanded={isOpen}
                        aria-label={`${isOpen ? "Collapse" : "Expand"} activity for ${described}`}
                        className="h-11 w-11 rounded sm:h-auto sm:w-auto sm:p-1"
                      >
                        <IconChevron open={isOpen} />
                      </Button>
                    </td>

                    {/* Resource: what the group is about, and the real,
                        middle-clickable link out of the row. */}
                    <td className="px-5 py-4">
                      <div className="flex items-baseline gap-2">
                        <span className="text-zinc-300">
                          {SUBJECT_LABEL[subject.kind]}
                        </span>
                        <Link
                          href={subject.href}
                          onClick={(e) => e.stopPropagation()}
                          className="font-mono text-xs text-zinc-200 transition-colors hover:text-blue-400"
                        >
                          {subject.id}
                        </Link>
                      </div>
                    </td>

                    <td className="px-5 py-4 text-zinc-400">
                      {summarize(group.children)}
                      {group.truncated && (
                        <p className="mt-0.5 text-xs text-amber-300">
                          Earlier activity may be missing
                        </p>
                      )}
                    </td>

                    {/* Latest outcome: the feed's icon, colored by outcome,
                        with the outcome in words beside it. */}
                    <td className="px-5 py-4" title={latest.title}>
                      <div className="flex items-center gap-2.5">
                        <ActivityIcon
                          kind={latest.kind}
                          status={latest.status}
                        />
                        <span className="font-mono text-xs text-zinc-300">
                          {latest.label}
                        </span>
                        <span className="text-xs text-zinc-400">
                          {ACTIVITY_STATUS_NAME[latest.status]}
                        </span>
                      </div>
                    </td>

                    {/* The instant, not "3m ago": this table is rendered on
                        the server first, and a clock read there is a
                        hydration mismatch (#24). */}
                    <td className="px-5 py-4 text-xs text-zinc-400">
                      <time dateTime={latest.timestamp}>
                        {fmtTimeWithSeconds(latest.timestamp)}
                      </time>
                    </td>
                  </RovingRow>

                  {isOpen && (
                    <tr className="bg-zinc-900/80">
                      <td colSpan={COLUMNS} className="p-0">
                        <div className="sticky left-0 w-[100cqw]">
                          <GroupTimeline
                            group={group}
                            windowLimit={windowLimit}
                          />
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </RovingRowsProvider>
        </tbody>
      </table>
    </div>
  );
}
