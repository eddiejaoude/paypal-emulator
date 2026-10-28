"use client";

import { useEffect, useId, useRef, useState } from "react";
import {
  cancelInvoiceAction,
  recordInvoicePaymentAction,
  sendInvoiceAction,
  type InvoiceActionResult,
} from "@/app/actions/invoice";
import { Button } from "@/components/ui/button";
import { NoActions } from "@/components/ui/empty-state";
import { RowActionCell } from "@/components/ui/row-action-cell";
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
 *
 * The Invoices table renders this inside a row that opens the invoice when it
 * is pressed (app/dashboard/invoices/page.tsx), so every branch with a button
 * is a RowActionCell, which keeps a press from opening the row too (#346).
 */
export function InvoiceActions({ invoiceId, status }: Props) {
  const toast = useToast();
  const { run: runAction, isPending } = useServerAction({
    fallbackError:
      "PayPal Emulator could not update that invoice. Reload the page to see the " +
      "invoice's status, then try again.",
  });
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const cancelQuestionId = useId();
  const keepRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const returnToCancel = useRef(false);

  useEffect(() => {
    if (confirmingCancel) {
      keepRef.current?.focus();
      return;
    }
    if (!returnToCancel.current) return;
    returnToCancel.current = false;
    cancelRef.current?.focus();
  }, [confirmingCancel]);

  function dismissCancel() {
    returnToCancel.current = true;
    setConfirmingCancel(false);
  }

  function run(
    headline: string,
    action: () => Promise<InvoiceActionResult>,
    afterSuccess?: () => void,
  ) {
    runAction(action, {
      onSuccess: (result) => {
        toast.success(actionMessage(headline, result), {
          link: actionLink(result),
        });
        afterSuccess?.();
      },
      onError: (message) => toast.error(message),
    });
  }

  if (status === "DRAFT") {
    return (
      <RowActionCell>
        <Button
          onClick={() =>
            run("Invoice sent", () => sendInvoiceAction(invoiceId))
          }
          disabled={isPending}
          title="Send the draft to its recipient: DRAFT becomes SENT"
          variant="primary"
          size="sm"
        >
          Send
        </Button>
      </RowActionCell>
    );
  }

  if (status === "SENT" || status === "PARTIALLY_PAID") {
    return (
      <RowActionCell
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !confirmingCancel) return;
          event.preventDefault();
          dismissCancel();
        }}
      >
        <Button
          onClick={() =>
            run("Payment recorded", () => recordInvoicePaymentAction(invoiceId))
          }
          disabled={isPending}
          title="Record the whole remaining balance as paid: fires INVOICING.INVOICE.PAID"
          variant="primary"
          size="sm"
        >
          Record payment
        </Button>
        {confirmingCancel ? (
          <>
            <span id={cancelQuestionId} className="text-[11px] text-red-400">
              Cancel this invoice? It cannot be undone from PayPal Emulator.
            </span>
            <Button
              ref={keepRef}
              onClick={dismissCancel}
              variant="default"
              size="sm"
              aria-describedby={cancelQuestionId}
            >
              Keep
            </Button>
            <Button
              onClick={() =>
                run(
                  "Invoice cancelled",
                  () => cancelInvoiceAction(invoiceId),
                  () => document.getElementById("main")?.focus(),
                )
              }
              disabled={isPending}
              variant="danger"
              size="sm"
              aria-describedby={cancelQuestionId}
            >
              Yes, cancel
            </Button>
          </>
        ) : (
          <Button
            ref={cancelRef}
            onClick={() => setConfirmingCancel(true)}
            disabled={isPending}
            title="Withdraw the invoice: fires INVOICING.INVOICE.CANCELLED"
            variant="default"
            size="sm"
          >
            Cancel
          </Button>
        )}
      </RowActionCell>
    );
  }

  return <NoActions />;
}
