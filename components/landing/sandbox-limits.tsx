import { IconExternal } from "@/components/ui/icons";

/**
 * What PayPal's own webhook simulator cannot do, and what PayPal Emulator does instead
 * (#1026). One component for the two first surfaces that say it, the landing
 * hero and the setup wizard's Welcome step, so they cannot drift apart.
 * README.md's intro carries the same two sentences by hand, because Markdown
 * cannot import this.
 *
 * Both limits are PayPal's own words, from the simulator page linked below
 * (read 2026-10-22): it posts "to any listener on HTTPS port 443", and its
 * mock events "cannot be resent" and "cannot be verified by posting back to
 * the PayPal verify-webhook-signature endpoint". The verification limit is
 * deliberately the postback one: the same page says a mock event CAN be
 * self-verified with the webhook id `WEBHOOK_ID`, so a bare "cannot be
 * verified" would overstate it.
 *
 * PayPal Emulator's half is what already ships: emulator deliveries are signed
 * SHA256withRSA, the emulator's own verify-webhook-signature recomputes the
 * signature rather than answering SUCCESS (README, "Webhook signature
 * verification: real, even offline"), and the webhook drawer's Retry forward
 * resends a delivery (components/dashboard/webhooks/payload-drawer.tsx).
 */
const PAYPAL_WEBHOOK_SIMULATOR_URL =
  "https://developer.paypal.com/api/rest/webhooks/simulator";

export function SandboxLimits({
  className,
  linkClassName,
}: {
  className: string;
  linkClassName: string;
}) {
  return (
    <p className={className}>
      PayPal&apos;s{" "}
      {/* A new tab, so the wizard is not lost, and the icon says so before
          the link is followed, as the Developer Dashboard link on step 2
          does. aria-hidden, so the name stays "webhook simulator". */}
      <a
        href={PAYPAL_WEBHOOK_SIMULATOR_URL}
        target="_blank"
        rel="noopener noreferrer"
        className={`inline-flex items-center gap-1 ${linkClassName}`}
      >
        webhook simulator
        <IconExternal />
      </a>{" "}
      only posts to a listener it can reach on HTTPS port 443, and its events
      cannot be resent, and cannot be verified through PayPal&apos;s
      verify-webhook-signature endpoint. PayPal Emulator delivers signed events
      to your app on localhost, verifies them on its own copy of that endpoint,
      and resends them.
    </p>
  );
}
