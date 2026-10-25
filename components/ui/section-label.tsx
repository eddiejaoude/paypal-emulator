import { cn } from "@/lib/cn";

/**
 * The paint every "SECTION NAME" label in PayPal Emulator wears — 51 copies of it
 * across 25 files before #188, in fourteen slightly different spellings.
 *
 * Exported for the callers that cannot render the component below: the
 * invoice and payout detail summaries (#553) put this vocabulary on a `<dt>`,
 * which `as` does not accept, so they compose the string through `cn`. They
 * override the size, weight and tracking, so what those two pages share with
 * the headings is the case and the color: measured, the `<dt>` resolves to
 * `uppercase text-zinc-400 text-[11px] font-normal tracking-wide`. Changing
 * the size or weight here therefore does not reach them.
 */
export const SECTION_LABEL =
  "text-xs font-semibold uppercase tracking-widest text-zinc-400";

/**
 * A small-caps section heading.
 *
 * `as` is what the label MEANS on its page: `h2`/`h3` where it names a region
 * of the document, `p` where it labels a control group and would otherwise
 * inject a heading into the outline, and `h1` on the one standalone page whose
 * title is a label: the buyer approval card on /approve (#670). Every #188
 * call site kept the element it had; the approval cards moved from `p` to a
 * heading in #670.
 *
 * `className` is merged with `cn`, so a caller's own utility WINS over the
 * default it conflicts with — `text-[10px]` beats `text-xs`, `font-normal`
 * beats `font-semibold`, `text-red-400` beats `text-zinc-400` — which is how
 * the fourteen spellings collapse onto one string without any of them
 * changing colour or size.
 */
export function SectionLabel({
  as: Tag = "h2",
  className,
  children,
  ...rest
}: React.ComponentProps<"h2"> & { as?: "h1" | "h2" | "h3" | "p" }) {
  return (
    <Tag className={cn(SECTION_LABEL, className)} {...rest}>
      {children}
    </Tag>
  );
}
