/**
 * How a delivery's verification state is presented: the short chip beside it,
 * the full explanation under Signature, and the one rule that decides whether
 * an unverified id is a synthetic event or a real unchecked delivery. Shared
 * by the feed's row chips and the drawer — pure, so neither can drift.
 */

import type { WebhookEvent } from "@/types";
import { MOCK_EVENT_ID_PREFIX } from "@/lib/sample-ids";

/**
 * Synthetic events — seeded samples and emulator/simulator deliveries — are
 * never PayPal-signed, so showing them as "unverified" would just be noise.
 * The sample prefix comes from the pure lib/sample-ids leaf; the emulator's
 * mirrors lib/webhook-store (a server-only module this client component
 * cannot import).
 */
export function isSyntheticEvent(id: string): boolean {
  return id.startsWith(MOCK_EVENT_ID_PREFIX) || id.startsWith("WH-MOCK-");
}

/** Short label + colour for the verification state, used in the drawer. */
export function verificationChip(event: WebhookEvent): {
  label: string;
  className: string;
} {
  switch (event.verification) {
    case "verified":
      return { label: "Verified by PayPal", className: "text-green-400" };
    case "studio-signed":
      return { label: "Studio-signed", className: "text-sky-400" };
    case "polled":
      return { label: "Polled", className: "text-orange-400" };
    case "failed":
      return { label: "FAILED", className: "text-red-400" };
    case "verification-pending":
      return { label: "Verification pending", className: "text-amber-400" };
    default:
      return {
        label: isSyntheticEvent(event.id) ? "Studio-signed" : "Unverified",
        className: "text-zinc-400",
      };
  }
}

/** The full explanation shown under "Signature". */
export function verificationDetail(event: WebhookEvent): string {
  switch (event.verification) {
    case "verified":
      return "Verified — PayPal confirmed this delivery's signature.";
    case "studio-signed":
      return (
        "Studio-signed — signed with Studio\u2019s offline key over this exact " +
        "body and checked locally, so tampering is caught. Verifiable against " +
        "the emulator; PayPal never delivered it."
      );
    case "polled":
      return (
        "Polled — fetched from PayPal's API and re-signed with Studio's " +
        "offline key. Verifiable through Studio's proxy/emulator; PayPal " +
        "itself never delivered it, so PayPal cannot verify it."
      );
    case "failed":
      return (
        "FAILED — the signature did not verify. Treat this payload as " +
        "untrusted: Studio did not act on it."
      );
    case "verification-pending":
      return (
        "Verification pending — Studio could not reach PayPal to check this " +
        "signature, so it is being held rather than judged. PayPal was asked " +
        "to deliver it again (Studio answered with a retryable status), and " +
        "you can ask PayPal now with Re-verify. Nothing is forwarded or " +
        "applied until an answer arrives."
      );
    default:
      return isSyntheticEvent(event.id)
        ? "Synthetic event (sample or simulator) \u2014 signed with Studio\u2019s offline key; verifiable against the emulator."
        : "Not verified — needs credentials and an active tunnel-registered webhook.";
  }
}
