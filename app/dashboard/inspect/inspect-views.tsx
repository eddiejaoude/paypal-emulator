import Link from "next/link";
import type { ApiLogEntry } from "@/lib/api-log-store";
import { fmtTimeWithSeconds, httpStatusClass } from "@/lib/format";
import type { InspectMatch } from "@/lib/inspect";
import { apiLogFilterHref } from "@/lib/request-filters";
import { ButtonLink } from "@/components/ui/button";
import { EmptyPanel } from "@/components/ui/empty-state";
import { SectionLabel } from "@/components/ui/section-label";

/**
 * The object inspector's three answers that do not redirect (#1223): an id
 * the pattern refuses, an id no record has, and an id several records have.
 * Each brings the page's one `<h1>`, inside the dashboard shell's `<main>`.
 */

const LINK_CLASS =
  "rounded-sm text-blue-400 underline-offset-2 transition-colors hover:text-blue-300 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500";

/** The page frame every answer shares. */
function InspectFrame({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex flex-col items-start gap-6 p-4 sm:p-6 lg:p-8">
      {children}
    </div>
  );
}

/**
 * No record has the id. `mentions` are the newest recorded calls whose text
 * contains it (a request or response body, a path, a debug id), null when
 * the id was refused and nothing was searched.
 */
export function InspectNotFound({
  id,
  mentions,
}: {
  id: string;
  mentions: { calls: ApiLogEntry[]; total: number } | null;
}) {
  return (
    <InspectFrame>
      <div className="flex flex-col gap-2">
        <h1 className="text-lg font-semibold break-all text-zinc-50">
          {id ? `No record has the id ${id}` : "No id to inspect"}
        </h1>
        <p className="text-sm text-zinc-400">
          {mentions === null
            ? "An id is letters, digits, hyphens and underscores, up to 128 characters. Paste one into the command palette to inspect it."
            : "PayPal Emulator holds no payment, subscription, invoice, payout, dispute or webhook delivery with this id, and no recorded call names it."}
        </p>
      </div>
      {mentions !== null && (
        <section aria-labelledby="inspect-mentions-title" className="w-full">
          <SectionLabel id="inspect-mentions-title" className="mb-4">
            Recorded calls that mention it
          </SectionLabel>
          {mentions.calls.length === 0 ? (
            <EmptyPanel
              message="No recorded call mentions this id."
              hint="Calls your app makes through the recording proxy are searched here: their paths, bodies and debug ids."
            />
          ) : (
            <div className="rounded-lg border border-zinc-800 bg-zinc-900">
              <ul className="divide-y divide-zinc-800">
                {mentions.calls.map((call) => (
                  <li
                    key={call.id}
                    className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-5 py-3 text-xs"
                  >
                    <span className="font-mono font-semibold text-zinc-300">
                      {call.method}
                    </span>
                    <Link
                      href={apiLogFilterHref({ log: call.id })}
                      className={`min-w-0 flex-1 font-mono break-all ${LINK_CLASS}`}
                    >
                      {call.path}
                    </Link>
                    <span
                      className={`font-mono font-semibold ${call.status === 0 ? "text-red-400" : httpStatusClass(call.status)}`}
                    >
                      {call.status === 0 ? "network error" : call.status}
                    </span>
                    <span className="font-mono text-zinc-400">
                      {fmtTimeWithSeconds(call.createdAt)}
                    </span>
                  </li>
                ))}
              </ul>
              <div className="border-t border-zinc-800 px-5 py-3">
                <ButtonLink
                  href={apiLogFilterHref({ q: id })}
                  variant="link"
                  className="text-xs text-blue-400 hover:text-blue-300"
                >
                  {mentions.total === 1
                    ? "Open the call that mentions this id"
                    : `Open all ${mentions.total} calls that mention this id`}
                </ButtonLink>
              </div>
            </div>
          )}
        </section>
      )}
    </InspectFrame>
  );
}

/** Several records have the id: each, by kind, linking to its page. */
export function InspectMatches({
  id,
  matches,
}: {
  id: string;
  matches: readonly InspectMatch[];
}) {
  return (
    <InspectFrame>
      <div className="flex flex-col gap-2">
        <h1 className="font-mono text-lg font-semibold break-all text-zinc-50">
          {id}
        </h1>
        <p className="text-sm text-zinc-400">
          {matches.length} records have this id. An id is only unique within one
          kind of resource, so open the one you meant.
        </p>
      </div>
      <ul className="w-full divide-y divide-zinc-800 rounded-lg border border-zinc-800 bg-zinc-900">
        {matches.map((match) => (
          <li
            key={match.href}
            className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-5 py-3 text-sm"
          >
            <Link href={match.href} className={`font-medium ${LINK_CLASS}`}>
              {match.label}
            </Link>
            <span className="min-w-0 text-xs break-all text-zinc-400">
              {match.detail}
            </span>
          </li>
        ))}
      </ul>
    </InspectFrame>
  );
}
