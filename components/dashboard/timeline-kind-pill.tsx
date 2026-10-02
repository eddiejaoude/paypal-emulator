import type { CustomerTimelineEvent } from "@/lib/paypal";

type TimelineKind = CustomerTimelineEvent["kind"];

/**
 * Kind hues: WHAT an entry on a customer's timeline is, never how it went.
 *
 * A separate table from badge.tsx's `chipStyles` for the reason
 * environment-chip.tsx gives: those colour an OUTCOME, and a kind is neither
 * a success nor a failure. How the entry went is already said beside the
 * pill, by the dot and the label colour the page paints from the event's own
 * `color`.
 *
 * The two coloured entries are the chip surface `chipStyles` uses, a `/50`
 * border and a `/40` fill over the panel behind it with a `-400` label, and
 * each keeps the family it always had. The pills used to be hand-rolled at
 * `/30` with `-500` labels, which is where #674 came from: over the
 * timeline's `bg-zinc-900` card, axe in Chromium measured the webhook pill at
 * 4.23:1, and tests/support/contrast.ts put the subscription pill at 4.51:1,
 * clear of 4.5:1 by a hundredth (tests/component/timeline-kind-pill.test.tsx
 * measures every entry with that resolver). `payment` instead wears the grey
 * `chipStyles.inert` wears today, an opaque border and a `/60` fill, so it
 * reads as a pill like the other two instead of a border on the card's own
 * colour. The literal is copied rather than referenced, for the reason the
 * first paragraph gives, so a recolour of `inert` does not move it.
 */
export const timelineKindStyles: Record<TimelineKind, string> = {
  payment: "border-zinc-700 bg-zinc-800/60 text-zinc-400",
  subscription: "border-blue-900/50 bg-blue-950/40 text-blue-400",
  webhook: "border-purple-900/50 bg-purple-950/40 text-purple-400",
};

/** The kind of one customer timeline entry, as a compact pill. */
export function TimelineKindPill({ kind }: { kind: TimelineKind }) {
  return (
    <span
      className={`rounded border px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-wider ${timelineKindStyles[kind]}`}
    >
      {kind}
    </span>
  );
}
