import {
  linksSandboxStatus,
  PAYPAL_SANDBOX_STATUS_URL,
  type ErrorExplanation,
} from "@/lib/paypal-errors";

/**
 * PayPal's sandbox status page, for a failure that may be PayPal's rather
 * than the developer's (#1033). A plain link: the page is never fetched, so
 * nothing reaches paypal-status.com until it is followed. It opens in a new
 * tab, so the failure being read stays open, and the accessible name says so
 * before it is followed, as the explorer's "PayPal reference" link does.
 *
 * Shared by the explanation card below, the error inbox's fallback for a
 * group with no catalog guidance, and the relay popovers' auto-sync failure
 * (components/layout/header), so the one destination reads one way.
 */
export function SandboxStatusLink() {
  return (
    <a
      href={PAYPAL_SANDBOX_STATUS_URL}
      target="_blank"
      rel="noopener noreferrer"
      className="rounded text-xs text-blue-400 underline underline-offset-2 hover:text-blue-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
    >
      PayPal sandbox status <span aria-hidden="true">↗</span>
      <span className="sr-only">(opens in a new tab)</span>
    </a>
  );
}

/**
 * One catalog explanation of a PayPal error: the identifier, what it means,
 * the likely cause, the fix, and PayPal's page for it.
 *
 * Server-safe (no hooks) and shared by the two places Studio explains an
 * error: the API Requests inspector under one failed call, and the
 * recurring-error inbox under a group of them (#355). One component, so the
 * same identifier never reads two ways.
 *
 * `target` and `status` are the call's (or the group's, whose key holds
 * both): a sandbox call PayPal did not answer, or answered with a 5xx, also
 * links PayPal's sandbox status page (linksSandboxStatus).
 */
export function ErrorExplanationCard({
  explanation,
  target,
  status,
}: {
  explanation: ErrorExplanation;
  target: string;
  status: number;
}) {
  const statusLink = linksSandboxStatus(target, status);
  return (
    <div className="rounded-lg border border-red-900/40 bg-red-950/10 p-4">
      <p className="font-mono text-xs font-semibold text-red-400">
        {explanation.code}
      </p>
      <p className="mt-1.5 text-xs text-zinc-300">{explanation.meaning}</p>
      <p className="mt-1 text-xs text-zinc-400">
        <span className="text-zinc-400">Likely cause:</span> {explanation.cause}
      </p>
      <p className="mt-1 text-xs text-zinc-400">
        <span className="text-zinc-400">Fix:</span> {explanation.fix}
      </p>
      {(explanation.docsUrl || statusLink) && (
        <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
          {explanation.docsUrl && (
            <a
              href={explanation.docsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-block text-xs text-blue-400 underline underline-offset-2 hover:text-blue-300"
            >
              PayPal docs →
            </a>
          )}
          {statusLink && <SandboxStatusLink />}
        </p>
      )}
    </div>
  );
}
