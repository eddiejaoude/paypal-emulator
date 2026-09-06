import { cn } from "@/lib/cn";

/**
 * The paint every "SECTION NAME" label in Studio wears — 51 copies of it
 * across 25 files before #188, in fourteen slightly different spellings.
 *
 * Exported for the same reason `buttonClass` is: a label that cannot render
 * this component (one built inside a template string) still has one place to
 * read the vocabulary from.
 */
export const SECTION_LABEL =
  "text-xs font-semibold uppercase tracking-widest text-zinc-400";

/**
 * A small-caps section heading.
 *
 * `as` is what the label MEANS on its page: `h2`/`h3` where it names a region
 * of the document, `p` where it labels a control group and would otherwise
 * inject a heading into the outline. Every call site keeps the element it had.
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
}: React.ComponentProps<"h2"> & { as?: "h2" | "h3" | "p" }) {
  return (
    <Tag className={cn(SECTION_LABEL, className)} {...rest}>
      {children}
    </Tag>
  );
}
