import { chipStyles, type ChipHue } from "@/components/ui/badge";
import type { InvoiceStatus } from "@/types";

/**
 * The colour an invoice status earns. Money in is green, money owed is amber,
 * a withdrawn invoice is grey, and a draft reads as unfinished rather than as
 * a problem — so a glance down the column says what needs chasing.
 *
 * The hue comes from the shared table (#188); this file's job is the mapping
 * and the words.
 */
const CHIP: Record<
  InvoiceStatus,
  { hue: ChipHue; label: string; title: string }
> = {
  DRAFT: {
    hue: "queued",
    label: "Draft",
    title: "Never sent — nothing is billed to anybody yet",
  },
  SENT: {
    hue: "waiting",
    label: "Sent",
    title: "Sent to the recipient, awaiting payment",
  },
  PARTIALLY_PAID: {
    hue: "partial",
    label: "Partly paid",
    title: "Some money in, a balance still outstanding",
  },
  PAID: {
    hue: "settled",
    label: "Paid",
    title: "Settled in full",
  },
  CANCELLED: {
    hue: "inert",
    label: "Cancelled",
    title: "Withdrawn after being sent",
  },
};

export function InvoiceStatusChip({ status }: { status: InvoiceStatus }) {
  const chip = CHIP[status];
  return (
    <span
      className={`rounded border px-2 py-0.5 text-[11px] font-medium ${chipStyles[chip.hue]}`}
      title={chip.title}
    >
      {chip.label}
    </span>
  );
}
