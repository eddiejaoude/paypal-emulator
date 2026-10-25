import { cn } from "@/lib/cn";

/**
 * A bordered panel on the page background — PayPal Emulator's one card box, written
 * out sixteen times across nine files before #188.
 *
 * Exported as a string as well as a component because five of those sixteen
 * are not a `<div>`: a `<section>` that names a region, an `<ol>`, a `<p>`
 * that IS the card, and two external `<a>`s. Same reasoning as `buttonClass`
 * — a caller that must render its own element still reads the box from here.
 */
export const CARD = "rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4";

/**
 * The common case: a card that is a plain box. `className` is merged with
 * `cn`, so layout the caller adds (`mt-4`, `flex flex-wrap items-center`)
 * composes and anything it conflicts with is replaced.
 */
export function Card({ className, ...rest }: React.ComponentProps<"div">) {
  return <div className={cn(CARD, className)} {...rest} />;
}
