"use client";

import {
  deletePaymentTokenAction,
  type VaultActionResult,
} from "@/app/actions/vault";
import { Button } from "@/components/ui/button";
import { actionMessage, useToast } from "@/components/ui/toast";
import { useServerAction } from "@/components/ui/use-server-action";

/**
 * The delete button on one saved payment method.
 *
 * Deliberately the only action offered: PayPal's vault has no "edit" — a
 * changed card is a new token — so a row can be forgotten and nothing else.
 */
export function DeleteSavedMethod({
  tokenId,
  label,
}: {
  tokenId: string;
  label: string;
}) {
  const toast = useToast();
  const { run, isPending } = useServerAction({
    fallbackError:
      "PayPal Emulator could not forget that payment method. Reload the page to see " +
      "whether it went, then try again.",
  });

  return (
    <Button
      onClick={() =>
        run(() => deletePaymentTokenAction(tokenId), {
          onSuccess: (result: VaultActionResult) =>
            toast.success(actionMessage(`Forgot ${label}`, result)),
          onError: (message) => toast.error(message),
        })
      }
      disabled={isPending}
      title={`Delete payment token ${tokenId}: fires VAULT.PAYMENT-TOKEN.DELETED, the event that tells your handler to stop charging it`}
      variant="default"
      size="sm"
    >
      Forget
    </Button>
  );
}
