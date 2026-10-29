import type { ReactNode } from "react";
import {
  PAYPAL_SANDBOX_STATUS_URL,
  type ErrorExplanation,
} from "@/lib/paypal-errors";

/**
 * A link to one of PayPal's pages, in a new tab so the failure being read
 * stays open. The `↗` says so to the eye and the `sr-only` text to a screen
 * reader before it is followed, with a visible focus outline: the pattern the
 * explorer's "PayPal reference" link set. One component, so the three links
 * an error explanation carries (PayPal's docs, its error reference, its
 * sandbox status) cannot drift into three styles again (#1033 review).
 */
export function ExternalLink({
  href,
  children,
}: {
  href: string;
  children: ReactNode;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="rounded text-xs text-blue-400 underline underline-offset-2 hover:text-blue-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
    >
      {children} <span aria-hidden="true">↗</span>
      <span className="sr-only">(opens in a new tab)</span>
    </a>
  );
}

/**
 * PayPal's sandbox status page, for a failure that may be PayPal's rather
 * than the developer's (#1033). A plain link: the page is never fetched, so
 * nothing reaches paypal-status.com until it is followed. The "Check PayPal
 * status" button that sits beside it (components/dashboard/
 * check-paypal-status.tsx, #1192) reads PayPal's status feed only when it is
 * pressed.
 *
 * It belongs to the CALL, not to any one explanation of it (its target and
 * status decide it, linksSandboxStatus), so each surface renders it once:
 * after the cards in the API Requests inspector and in the error inbox, and
 * after the auto-sync failure sentence in the relay popovers
 * (components/layout/header).
 */
export function SandboxStatusLink() {
  return (
    <ExternalLink href={PAYPAL_SANDBOX_STATUS_URL}>
      PayPal sandbox status
    </ExternalLink>
  );
}

/**
 * One catalog explanation of a PayPal error: the identifier, what it means,
 * the likely cause, the fix, and PayPal's page for it.
 *
 * Server-safe (no hooks) and shared by the two places PayPal Emulator explains an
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
        <p className="mt-2">
          <ExternalLink href={explanation.docsUrl}>PayPal docs</ExternalLink>
        </p>
      )}
    </div>
  );
}
