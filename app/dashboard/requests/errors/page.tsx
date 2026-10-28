import type { Metadata } from "next";
import { ErrorInboxView } from "@/components/dashboard/error-inbox";
import { ButtonLink } from "@/components/ui/button";
import { ERROR_INBOX_WINDOW, getErrorInbox } from "@/lib/api-log-store";

export const metadata: Metadata = { title: "Recurring errors" };

/**
 * Recurring errors: the API Requests log's failed calls, grouped (#355).
 *
 * Under /dashboard/requests on purpose: it is a second reading of the same
 * log rather than a new surface, so the rail keeps API Requests highlighted
 * (isNavItemActive matches by prefix) and each group links back into that
 * table filtered to exactly its calls (`?errorGroup=`).
 *
 * Read-only. Rendered on every request like the rest of the dashboard
 * (app/dashboard/layout.tsx sets force-dynamic), and refreshed by the same
 * SSE nudge, so a failure that lands while the page is open joins its group.
 */
export default async function RecurringErrorsPage() {
  const inbox = await getErrorInbox();

  return (
    <div className="flex flex-col gap-6 p-4 sm:p-6 lg:p-8">
      <div>
        <ButtonLink
          href="/dashboard/requests"
          variant="link"
          className="text-xs text-blue-400 hover:text-blue-300"
        >
          Back to API Requests
        </ButtonLink>
        <h1 className="mt-2 text-xl font-semibold text-zinc-50">
          Recurring errors
        </h1>
        <p className="mt-1 text-sm text-zinc-400">
          Failed calls from the newest {ERROR_INBOX_WINDOW} recorded requests,
          grouped when they share a source, target, method, endpoint, status and
          PayPal issue, most frequent first. Two errors are never merged because
          they share a status, and the emulator and the sandbox are always
          grouped apart.
        </p>
        <p className="mt-1 text-sm text-zinc-400">
          Guidance comes from PayPal Emulator&apos;s error catalog. A response
          PayPal Emulator does not recognize stays unknown and gets no advice.
          Credentials are never shown: the log stores them redacted.
        </p>
      </div>

      <ErrorInboxView inbox={inbox} window={ERROR_INBOX_WINDOW} />
    </div>
  );
}
