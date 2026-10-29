import { CredentialHintDismiss } from "@/components/dashboard/credential-hint-dismiss";
import type { CredentialHint } from "@/lib/credential-hint";

/**
 * The credential/target mismatch hint (#1192), at the top of API Requests
 * and above the first-session card on the Overview: what the developer's
 * last token exchange sent, when it does not match the API target
 * (lib/credential-hint.ts says when). The page reads `hint` in its own data
 * wave (credentialHintForRender), so the hint adds no second round trip.
 *
 * The sentence is a polite status region so a page that loads with it is
 * announced; Dismiss sits beside it rather than inside it, so the
 * announcement is the sentence alone.
 */
export function CredentialTargetHint({ hint }: { hint: CredentialHint }) {
  return (
    <div
      data-testid="credential-target-hint"
      className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-amber-900/40 bg-amber-950/20 px-4 py-3"
    >
      <p role="status" className="min-w-0 flex-1 text-sm text-amber-200">
        {hint.message}
      </p>
      <CredentialHintDismiss exchangeId={hint.exchangeId} />
    </div>
  );
}
