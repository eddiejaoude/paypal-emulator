/**
 * The row-action button vocabulary — one class string per weight, so a
 * developer scanning a table row reads the SAME shape for the same kind of
 * consequence everywhere in Studio:
 *
 *   BTN         safe and reversible (Capture, Suspend, Keep, Reactivate)
 *   BTN_DANGER  destructive or terminal (Refund, Void, Cancel subscription)
 *   BTN_PRIMARY the required next step — nothing else moves until it is taken
 *               (a pending order's "Approve →", a revise's "Approve change →")
 *
 * These lived as three verbatim copies in payment-actions, subscriber-actions
 * and dispute-actions, which is how they drifted: the same weight rendered as
 * a bordered button in one row and an underlined link in the next. Kept as
 * plain strings rather than a Button component because the call sites are
 * `<button>`, `<Link>` and confirm-step controls alike, and only the paint is
 * shared.
 */

export const BTN =
  "rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-[11px] text-zinc-300 transition-colors hover:bg-zinc-700 hover:text-zinc-100 disabled:cursor-wait disabled:opacity-50";

export const BTN_DANGER =
  "rounded border border-red-900/50 px-2 py-1 text-[11px] text-red-400 transition-colors hover:border-red-800 hover:bg-red-950/30 disabled:cursor-wait disabled:opacity-50";

export const BTN_PRIMARY =
  "rounded border border-sky-900/60 bg-sky-950/30 px-2 py-1 text-[11px] text-sky-400 transition-colors hover:border-sky-800 hover:bg-sky-950/50 hover:text-sky-300 disabled:cursor-wait disabled:opacity-50";
