import {
  ErrorExplanationCard,
  ExternalLink,
  SandboxStatusLink,
} from "@/components/dashboard/error-explanation-card";
import { CheckPayPalStatusButton } from "@/components/dashboard/check-paypal-status";
import { methodStyle } from "@/components/dashboard/request-styles";
import { EnvironmentChip } from "@/components/ui/environment-chip";
import { ButtonLink } from "@/components/ui/button";
import { EmptyPanel } from "@/components/ui/empty-state";
import { IconChevron } from "@/components/ui/icons";
import { SectionLabel } from "@/components/ui/section-label";
import {
  errorGroupHref,
  errorGroupOutcome,
  FAILURE_CLASS_LABELS,
  FAILURE_CLASSES,
  REQUEST_SOURCE_LABELS,
  trendSummary,
  type ErrorGroup,
  type ErrorInbox,
} from "@/lib/error-groups";
import { fmtTimeWithSeconds, httpStatusClass } from "@/lib/format";
import { linksSandboxStatus, RESPONSES_DOCS } from "@/lib/paypal-errors";
import {
  RESOURCE_KIND_LABELS,
  resourceRefKey,
} from "@/lib/request-correlation";

/**
 * The recurring-error inbox (#355): failed calls in the retained window,
 * grouped by lib/error-groups.ts and ranked by how often they happened.
 *
 * Server-safe and hook-free. Each group is a native `<details>`, which
 * carries the keyboard contract (the summary is focusable, Enter and Space
 * toggle it) and keeps its open state across the SSE-driven refresh, because
 * React never set the `open` attribute it would otherwise reconcile away.
 */

function calls(count: number): string {
  return count === 1 ? "1 call" : `${count} calls`;
}

function When({ iso }: { iso: string }) {
  return <time dateTime={iso}>{fmtTimeWithSeconds(iso)}</time>;
}

/**
 * The occurrences per slice of the window as bars, and the same fact as a
 * sentence. The bars are decoration for a sighted skim; the sentence is what
 * every reader gets, so the bars are hidden from assistive tech.
 */
function Trend({ trend }: { trend: readonly number[] }) {
  const peak = Math.max(1, ...trend);
  const { older, newer, direction } = trendSummary(trend);
  const word =
    direction === "new"
      ? "New"
      : direction === "rising"
        ? "Rising"
        : direction === "falling"
          ? "Falling"
          : "Steady";
  return (
    <span className="flex items-center gap-2">
      <span aria-hidden="true" className="flex h-4 items-end gap-px">
        {trend.map((count, index) => (
          <span
            key={index}
            className={count > 0 ? "w-1 bg-red-400/70" : "w-1 bg-zinc-800"}
            style={{ height: `${Math.max(2, (count / peak) * 16)}px` }}
          />
        ))}
      </span>
      <span>
        {word}: {older} in the older half of the window, {newer} in the newer
        half.
      </span>
    </span>
  );
}

/**
 * What PayPal Emulator can honestly say about a group. The catalog's explanation
 * where it has one; the plain statement that it has none, with PayPal's
 * reference, where the identifier is real but uncatalogued; and nothing but
 * "unknown" where the body named no identifier at all (#355 acceptance: an
 * unknown shape is never handed guessed advice).
 *
 * A group of sandbox calls PayPal did not answer, or answered with a 5xx,
 * links PayPal's sandbox status page once, in every branch but PayPal Emulator's own
 * refusal (#1033). That is not a guess about the body: the group's key holds
 * its target and status, so every call in it went to the sandbox and got
 * that answer, and a 502 gateway page is the unknown shape an outage most
 * often has.
 */
function Guidance({ group }: { group: ErrorGroup }) {
  if (group.failureClass === "paypal-emulator-refusal") {
    return (
      <section>
        <SectionLabel as="p" className="mb-1.5">
          Why PayPal Emulator refused
        </SectionLabel>
        <p className="text-xs text-zinc-300">
          PayPal Emulator answered these calls itself and did not forward them.
          {group.message ? ` Its message: ${group.message}` : ""}
        </p>
      </section>
    );
  }
  const statusLink = linksSandboxStatus(group.target, group.status);
  if (group.explanations.length > 0) {
    return (
      <section>
        <SectionLabel as="p" className="mb-1.5">
          What this error means
        </SectionLabel>
        <div className="space-y-2">
          {group.explanations.map((explanation) => (
            <ErrorExplanationCard
              key={explanation.code}
              explanation={explanation}
            />
          ))}
        </div>
        {statusLink && (
          <div className="mt-2">
            <SandboxStatusLink />
            <CheckPayPalStatusButton />
          </div>
        )}
      </section>
    );
  }
  const named = group.identifiers.length > 0;
  return (
    <section>
      <SectionLabel as="p" className="mb-1.5">
        What this error means
      </SectionLabel>
      <p className="text-xs text-zinc-300">
        {named
          ? `PayPal Emulator has no guidance for ${group.identifiers.join(", ")}. Read the raw responses below, and PayPal's error reference for the identifier.`
          : "Unknown error shape. The response names no PayPal issue, so PayPal Emulator offers no advice for it. Read the raw responses below."}
      </p>
      {(named || statusLink) && (
        <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
          {named && (
            <ExternalLink href={RESPONSES_DOCS}>
              PayPal error reference
            </ExternalLink>
          )}
          {statusLink && <SandboxStatusLink />}
        </p>
      )}
      {statusLink && <CheckPayPalStatusButton />}
    </section>
  );
}

function GroupCard({ group }: { group: ErrorGroup }) {
  const primary =
    group.status === 0
      ? "No response"
      : (group.identifiers[0] ?? "Unknown error shape");
  return (
    <li>
      <details
        data-testid="error-group"
        className="group rounded-lg border border-zinc-800 bg-zinc-900"
      >
        <summary className="flex cursor-pointer list-none gap-3 px-5 py-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500 [&::-webkit-details-marker]:hidden">
          <span className="pt-0.5 text-zinc-400">
            <IconChevron open={false} className="group-open:rotate-90" />
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-1.5">
            <span className="flex flex-wrap items-center gap-2">
              <span className="rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 text-[11px] font-medium text-zinc-200">
                {FAILURE_CLASS_LABELS[group.failureClass]}
              </span>
              <span className="font-mono text-sm font-semibold text-red-400">
                {primary}
              </span>
              <span className="text-sm text-zinc-100">
                {calls(group.count)}
              </span>
            </span>
            <span className="flex flex-wrap items-center gap-2 text-xs">
              <span
                className={`rounded px-1.5 py-0.5 font-mono text-[11px] font-semibold ${methodStyle(group.method)}`}
              >
                {group.method}
              </span>
              <span className="font-mono break-all text-zinc-300">
                {group.endpoint}
              </span>
              <EnvironmentChip target={group.target}>
                {group.target}
              </EnvironmentChip>
              <span className="text-zinc-400">
                {REQUEST_SOURCE_LABELS[group.source]}
              </span>
            </span>
            <span className="text-xs text-zinc-400">
              <span
                className={`font-mono ${group.status === 0 ? "text-red-400" : httpStatusClass(group.status)}`}
              >
                {errorGroupOutcome(group)}
              </span>
              . {group.count} of {calls(group.endpointCalls)} to this endpoint
              failed this way. First seen <When iso={group.firstSeen} />, last
              seen <When iso={group.lastSeen} />.
            </span>
            <span className="text-xs text-zinc-400">
              <Trend trend={group.trend} />
            </span>
          </span>
        </summary>

        <div className="space-y-4 border-t border-zinc-800 px-5 pb-5 pt-4">
          <Guidance group={group} />

          {group.message &&
            group.failureClass !== "paypal-emulator-refusal" && (
              <section>
                <SectionLabel as="p" className="mb-1.5">
                  Latest message in the response
                </SectionLabel>
                <p className="text-xs text-zinc-300">{group.message}</p>
              </section>
            )}

          <section>
            <SectionLabel as="p" className="mb-1.5">
              Affected resources
            </SectionLabel>
            {group.resources.length > 0 ? (
              <ul className="flex flex-wrap gap-2 text-xs">
                {group.resources.map((ref) => (
                  <li key={resourceRefKey(ref.kind, ref.id)}>
                    <ButtonLink
                      href={`/dashboard/requests?${new URLSearchParams({ resource: ref.id, kind: ref.kind }).toString()}`}
                      variant="link"
                      className="font-mono text-blue-400 hover:text-blue-300"
                    >
                      {RESOURCE_KIND_LABELS[ref.kind]} {ref.id}
                    </ButtonLink>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-zinc-400">
                None of these calls named a PayPal resource in its path or
                response.
              </p>
            )}
          </section>

          <section>
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
              <SectionLabel as="p">Every call in this group</SectionLabel>
              <ButtonLink
                href={errorGroupHref(group.id)}
                variant="link"
                className="text-xs text-blue-400 hover:text-blue-300"
              >
                Show these {calls(group.count)} in API Requests
              </ButtonLink>
            </div>
            <div className="overflow-x-auto rounded-lg border border-zinc-800">
              <table className="w-full min-w-[36rem] text-xs">
                <thead>
                  <tr className="border-b border-zinc-800 text-left text-zinc-400">
                    <th className="px-3 py-2 font-medium">Time</th>
                    <th className="px-3 py-2 font-medium">Request path</th>
                    <th className="px-3 py-2 font-medium">Debug ID</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800">
                  {group.members.map((member) => (
                    <tr key={member.id}>
                      <td className="px-3 py-2 whitespace-nowrap text-zinc-400">
                        <When iso={member.createdAt} />
                      </td>
                      <td className="px-3 py-2 font-mono break-all text-zinc-300">
                        {member.path}
                      </td>
                      <td className="px-3 py-2 font-mono text-zinc-400">
                        {member.debugId ?? "not reported"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </details>
    </li>
  );
}

export function ErrorInboxView({
  inbox,
  window,
}: {
  inbox: ErrorInbox;
  /** How many of the newest calls the inbox reads. */
  window: number;
}) {
  if (inbox.groups.length === 0) {
    return (
      <EmptyPanel
        title="No failed requests"
        message={
          inbox.totalCalls === 0
            ? "Nothing has been recorded yet, so there is nothing to group."
            : `None of the ${calls(inbox.totalCalls)} recorded failed.`
        }
        hint="Point your app's PAYPAL_API_BASE at /api/paypal and every failure it meets lands here, grouped."
        action={
          <ButtonLink href="/dashboard/requests">Open API Requests</ButtonLink>
        }
      />
    );
  }

  const byClass = FAILURE_CLASSES.flatMap((failureClass) => {
    const inClass = inbox.groups.filter(
      (group) => group.failureClass === failureClass,
    );
    return inClass.length > 0
      ? [
          {
            failureClass,
            groups: inClass.length,
            calls: inClass.reduce((sum, group) => sum + group.count, 0),
          },
        ]
      : [];
  });

  return (
    <div className="flex flex-col gap-4">
      <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4">
        <p className="text-sm text-zinc-100">
          {calls(inbox.failedCalls)} failed out of the newest{" "}
          {calls(inbox.totalCalls)} recorded (window: the newest {window}), in{" "}
          {inbox.groups.length === 1
            ? "1 group"
            : `${inbox.groups.length} groups`}
          .
        </p>
        <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-zinc-400">
          {byClass.map((entry) => (
            <li key={entry.failureClass}>
              <span className="text-zinc-200">
                {FAILURE_CLASS_LABELS[entry.failureClass]}
              </span>
              : {calls(entry.calls)} in{" "}
              {entry.groups === 1 ? "1 group" : `${entry.groups} groups`}
            </li>
          ))}
        </ul>
      </div>
      <ol
        className="flex flex-col gap-3"
        aria-label="Error groups, most frequent first"
      >
        {inbox.groups.map((group) => (
          <GroupCard key={group.id} group={group} />
        ))}
      </ol>
    </div>
  );
}
