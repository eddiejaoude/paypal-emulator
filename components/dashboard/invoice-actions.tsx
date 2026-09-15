"use client";

import {
  cancelInvoiceAction,
  recordInvoicePaymentAction,
  sendInvoiceAction,
  type InvoiceActionResult,
} from "@/app/actions/invoice";
import { Button } from "@/components/ui/button";
import { actionLink, actionMessage, useToast } from "@/components/ui/toast";
import { useServerAction } from "@/components/ui/use-server-action";
import type { InvoiceStatus } from "@/types";

interface Props {
  invoiceId: string;
  status: InvoiceStatus;
}

/**
 * The actions an invoice's CURRENT status allows, and only those: a draft can
 * be sent, a sent (or part-paid) invoice can be paid or cancelled, and a
 * settled or cancelled one offers nothing. The emulator enforces the same
 * rules server-side — this only stops the developer being offered a button
 * that would 422.
 */
export function InvoiceActions({ invoiceId, status }: Props) {
  const toast = useToast();
  const { run: runAction, isPending } = useServerAction({
    fallbackError:
      "Studio could not update that invoice. Reload the page to see the " +
      "invoice's status, then try again.",
  });

  function run(headline: string, action: () => Promise<InvoiceActionResult>) {
    runAction(action, {
      onSuccess: (result) =>
        toast.success(actionMessage(headline, result), {
          link: actionLink(result),
        }),
      onError: (message) => toast.error(message),
    });
  }

  if (status === "DRAFT") {
    return (
      <Button
        onClick={() => run("Invoice sent", () => sendInvoiceAction(invoiceId))}
        disabled={isPending}
        title="Send the draft to its recipient — DRAFT becomes SENT"
        variant="primary"
        size="sm"
      >
        Send
      </Button>
    );
  }

  if (status === "SENT" || status === "PARTIALLY_PAID") {
    return (
      <span className="inline-flex flex-wrap items-center gap-1.5">
        <Button
          onClick={() =>
            run("Payment recorded", () => recordInvoicePaymentAction(invoiceId))
          }
          disabled={isPending}
          title="Record the whole remaining balance as paid — fires INVOICING.INVOICE.PAID"
          variant="primary"
          size="sm"
        >
          Record payment
        </Button>
        <Button
          onClick={() =>
            run("Invoice cancelled", () => cancelInvoiceAction(invoiceId))
          }
          disabled={isPending}
          title="Withdraw the invoice — fires INVOICING.INVOICE.CANCELLED"
          variant="default"
          size="sm"
        >
          Cancel
        </Button>
      </span>
    );
  }

  return <span className="text-[11px] text-zinc-400">—</span>;
}
