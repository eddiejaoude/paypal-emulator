import type { ErrorExplanation } from "@/lib/paypal-errors";

/**
 * One catalog explanation of a PayPal error: the identifier, what it means,
 * the likely cause, the fix, and PayPal's page for it.
 *
 * Server-safe (no hooks) and shared by the two places Studio explains an
 * error: the API Requests inspector under one failed call, and the
 * recurring-error inbox under a group of them (#355). One component, so the
 * same identifier never reads two ways.
 */
export function ErrorExplanationCard({
  explanation,
}: {
  explanation: ErrorExplanation;
}) {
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
      {explanation.docsUrl && (
        <a
          href={explanation.docsUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-2 inline-block text-xs text-blue-400 underline underline-offset-2 hover:text-blue-300"
        >
          PayPal docs →
        </a>
      )}
    </div>
  );
}
