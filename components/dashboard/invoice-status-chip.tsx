import type { InvoiceStatus } from "@/types";

/**
 * The colour an invoice status earns. Money in is green, money owed is amber,
 * a withdrawn invoice is grey, and a draft reads as unfinished rather than as
 * a problem — so a glance down the column says what needs chasing.
 */
const CHIP: Record<
  InvoiceStatus,
  { className: string; label: string; title: string }
> = {
  DRAFT: {
    className: "border-zinc-700 bg-zinc-800/60 text-zinc-300",
    label: "Draft",
    title: "Never sent — nothing is billed to anybody yet",
  },
  SENT: {
    className: "border-amber-900/50 bg-amber-950/40 text-amber-400",
    label: "Sent",
    title: "Sent to the recipient, awaiting payment",
  },
  PARTIALLY_PAID: {
    className: "border-blue-900/50 bg-blue-950/40 text-blue-400",
    label: "Partly paid",
    title: "Some money in, a balance still outstanding",
  },
  PAID: {
    className: "border-green-900/50 bg-green-950/40 text-green-400",
    label: "Paid",
    title: "Settled in full",
  },
  CANCELLED: {
    className: "border-zinc-700 bg-zinc-800/60 text-zinc-400",
    label: "Cancelled",
    title: "Withdrawn after being sent",
  },
};

export function InvoiceStatusChip({ status }: { status: InvoiceStatus }) {
  const chip = CHIP[status];
  return (
    <span
      className={`rounded border px-2 py-0.5 text-[11px] font-medium ${chip.className}`}
      title={chip.title}
    >
      {chip.label}
    </span>
  );
}
