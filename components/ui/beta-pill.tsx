import { cn } from "@/lib/cn";

/**
 * The "Beta" pill beside the PayPal Emulator name: the dashboard rail's brand
 * row and the landing page header (#1361). One definition, so the contrast
 * reasoning below travels with every copy.
 *
 * blue-700, not blue-500: white on blue-500 measures 3.76:1, and at 10px
 * bold this pill is SMALL text, which WCAG AA holds to 4.5:1. axe reports it
 * as a serious color-contrast violation, and e2e/a11y.spec.ts fails the whole
 * suite on serious findings. blue-700 is 6.83:1, so the pill keeps its bright
 * treatment with headroom rather than sitting on the threshold.
 *
 * Sentence case, so no `uppercase tracking-wider`: the house voice rules say
 * "not ALL CAPS for emphasis".
 *
 * Its width is budgeted by the dashboard rail's brand row, which has 9.5px
 * to spare beside it (measured, and explained at the brand row in
 * components/layout/sidebar.tsx). Widen the padding or the text and the
 * rail's logo mark shrinks first, so measure the rail after any change.
 *
 * `className` is merged with `cn`, so a caller can add a display rule (the
 * landing header hides it below `sm`, where the name has no room for it).
 */
export function BetaPill({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "shrink-0 rounded-full border border-blue-400 bg-blue-700 px-1.5 py-0.5 text-[10px] font-bold leading-none text-white shadow-sm shadow-blue-700/30",
        className,
      )}
    >
      Beta
    </span>
  );
}
