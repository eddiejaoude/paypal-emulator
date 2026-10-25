"use client";

/**
 * The buyer's step between creating an order or subscription and using it,
 * per target (#1022).
 *
 * On the emulator it is a button that opens PayPal Emulator's own consent as the
 * dashboard overlay (app/dashboard/@modal/(...)approve), so the Test Lab and
 * the id it auto-filled stay beneath it. router.push keeps the soft
 * navigation that interception needs, the call the Payments row's Approve →
 * already makes (components/dashboard/payment-actions.tsx). The emulator's own
 * approve link is absolute (lib/emulator/wire.ts), so following it would be a
 * hard navigation that skips the overlay.
 *
 * On PayPal's sandbox the buyer is a real sandbox account signing in on
 * paypal.com, so it stays a new-tab link to the approve URL PayPal returned.
 */

import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";

/** The control's name, also what the hints tell the reader to do. */
export const APPROVE_AS_BUYER = "Approve as the buyer";

export function ApproveInPlaceButton({ token }: { token: string }) {
  const router = useRouter();
  return (
    <Button
      type="button"
      variant="primary"
      onClick={() => router.push(`/approve?token=${encodeURIComponent(token)}`)}
    >
      {APPROVE_AS_BUYER}
    </Button>
  );
}

/** PayPal's approve URL in a new tab; the caller has checked the scheme. */
export function SandboxApproveLink({ href }: { href: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-blue-400 underline underline-offset-2 hover:text-blue-300"
    >
      approve it
    </a>
  );
}
