/**
 * How a record's PROVENANCE is presented: a chip saying how PayPal Emulator came to
 * have the record, plus the explanation behind it.
 *
 * For payments, the chip marks a row PayPal Emulator observed before PayPal's
 * reporting API published it. One table and one component, shared by the
 * payments table and the payment detail page, so the two surfaces cannot
 * drift on which rows are money and which are only sightings — the same split
 * `getPaymentAggregates` applies when it counts LEDGER_PAYMENT_SOURCES only.
 * The generic `ProvenanceChip` below is also what marks a seeded sample
 * delivery on the Overview (components/dashboard/webhooks/sample-chip.tsx).
 *
 * Follows the webhook feed's chip vocabulary (components/dashboard/webhooks/
 * verification.ts): a short lowercase word saying HOW PayPal Emulator came to have
 * the record, in a hue from the shared table in components/ui/badge.
 */

import { chipStyles, type ChipHue } from "@/components/ui/badge";
import type { PaymentSource } from "@/types";

/** What one provenance chip says: its word, its hue, and its explanation. */
export interface ChipProvenance {
  /** The word on the chip. */
  label: string;
  /** A hue from the shared chip table, never a hand-rolled color. */
  hue: ChipHue;
  /** The fact and its consequence, read on hover, focus and by a screen reader. */
  tooltip: string;
}

/** A payment's chip: the fact is what PayPal Emulator saw, and that it is not counted. */
export type PaymentProvenance = ChipProvenance;

/**
 * The two SIGHTINGS say the same thing about the money, so they say it in
 * the same words. Three hours is PayPal's own documented reporting delay for
 * Transaction Search, which is the whole reason an observed row exists.
 */
const NOT_COUNTED =
  "PayPal can take up to three hours to publish a transaction, so this " +
  "payment is listed here but not counted in the Overview figures.";

/**
 * Ledger sources map to `null` deliberately: `reporting` is PayPal's own
 * Transaction Search, and offline the `emulator` IS the ledger. The plain,
 * unmarked row is the settled one, which is what makes the chip's
 * DISAPPEARANCE meaningful: when the reporting row lands and supersedes the
 * observation, the mark goes away by itself.
 *
 * On the words:
 *
 *   `proxied`    mirrors the feed's `polled` — one lowercase past participle
 *                naming how PayPal Emulator got the record rather than what happened
 *                to the money. A developer who has PayPal Emulator's recording proxy
 *                in front of their app reads it correctly at a glance,
 *                because it names the feature that produced the row.
 *   `fetched`    and NOT `approved`, even though this row arrives on the
 *                buyer's approval return: `APPROVED` is a PaymentStatus with
 *                its own Badge, rendered immediately beside this chip in the
 *                same status cell. "approved" next to `APPROVED` would read
 *                as an echo of the status instead of a claim about
 *                provenance. `fetched` says what PayPal Emulator did, which is the
 *                fact the chip exists to state.
 *   `confirmed`  PayPal itself said the capture happened, in a webhook
 *                delivery whose signature it verified (or one PayPal Emulator polled
 *                from PayPal's own event API). Past participle like the other
 *                two, and a stronger word on purpose: this row is not a
 *                sighting of the developer's traffic, it is PayPal's own
 *                statement, with PayPal's fee on it. Its tooltip says so
 *                instead of reusing the sightings' sentence (#334).
 *
 * All three wear `waiting`, the badge surface's "in flight, waiting on
 * PayPal" hue, because that is exactly the state: the payment is real and
 * PayPal Emulator is waiting for PayPal's ledger to catch up. Not `unknown` (PayPal Emulator
 * knows precisely what this row is) and not `inert` (nothing here is over).
 * Sharing one hue is badge.tsx's rule: the hue carries the outcome, the label
 * tells rows with the same outcome apart. A confirmation's outcome is the
 * same as a sighting's (real, not counted yet), so its hue is too.
 */
export const PAYMENT_PROVENANCE: Record<
  PaymentSource,
  PaymentProvenance | null
> = {
  reporting: null,
  emulator: null,
  proxy: {
    label: "proxied",
    hue: "waiting",
    tooltip:
      "PayPal Emulator saw this order pass through its recording proxy when your app " +
      "called PayPal, before PayPal's reporting API published it. " +
      NOT_COUNTED,
  },
  orders_api: {
    label: "fetched",
    hue: "waiting",
    tooltip:
      "PayPal Emulator fetched this order from the Orders API when the buyer returned " +
      "from approval, before PayPal's reporting API published it. " +
      NOT_COUNTED,
  },
  webhook: {
    label: "confirmed",
    hue: "waiting",
    tooltip:
      "PayPal confirmed this capture in a verified webhook event, with its " +
      "status and fee. Transaction Search can take up to three hours to " +
      "publish it, so until then it is listed here but not counted in the " +
      "Overview figures.",
  },
};

/**
 * The payment chip: nothing for a ledger row, so a `reporting` or `emulator`
 * row renders exactly as it did before this existed.
 */
export function PaymentProvenanceChip({
  source,
  className,
}: {
  source: PaymentSource;
  /** Extra layout classes only: margin, alignment. */
  className?: string;
}) {
  const provenance = PAYMENT_PROVENANCE[source];
  if (!provenance) return null;

  return <ProvenanceChip {...provenance} className={className} />;
}

/**
 * The chip itself, for any record whose provenance needs saying inside a
 * link or a table row: a payment sighting above, and the Overview's seeded
 * sample webhook deliveries (#1018).
 *
 * Accessibility, since a hue alone would say nothing to most of the people
 * who need this:
 *
 *   - The chip carries the WORD. Color is decoration on top of text.
 *   - The chip is focusable, so the explanation is reachable with the
 *     keyboard alone. Hover-only (the feed's `group-hover` tooltip) is not
 *     enough, and the row cannot carry it: roving-rows gives each `<tr>` its
 *     own `aria-label`, which replaces the row's contents when the row is
 *     focused, so a chip that is not focusable in its own right is never
 *     announced.
 *   - The explanation lives INSIDE the focusable chip as visually hidden
 *     text rather than in an `aria-describedby` target. A described-by id has
 *     to be unique per instance, and this renders once per table row and also
 *     inside a Server Component (the detail page, where `useId` cannot run),
 *     so the id would have to be threaded in from every caller to stay
 *     unique. Text inside the focused element is announced by every screen
 *     reader with no id at all. The visible copy is `aria-hidden`, so the
 *     sentence is read once, not twice.
 */
export function ProvenanceChip({
  label,
  hue,
  tooltip,
  className,
}: ChipProvenance & {
  /** Extra layout classes only: margin, alignment. */
  className?: string | undefined;
}) {
  return (
    <span className={`group relative inline-block ${className ?? ""}`}>
      <span
        tabIndex={0}
        className={`inline-block rounded border px-2 py-0.5 text-[11px] font-medium ${chipStyles[hue]} focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500`}
      >
        {label}
        <span className="sr-only"> {tooltip}</span>
      </span>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute bottom-full left-1/2 z-20 mb-2 w-max max-w-72 -translate-x-1/2 rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-left text-xs font-normal leading-snug text-zinc-300 opacity-0 shadow-lg transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100"
      >
        {tooltip}
      </span>
    </span>
  );
}
